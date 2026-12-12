/**
 * T-ID1 through T-ID10. Local facilitator, no production host.
 * A new authorization with the same Idempotency-Key must not settle twice.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.HUB_CATALOG_OFFLINE = 'true';
process.env.TASK_STORE_PERSIST = 'false';

const { openStore } = await import('../../chit-store/store.js');
const { MAINNET_CHECKPOINT } = await import('../../chit-sealer/mainnet-pin.js');
const { setV13Runtime, readV13Runtime, resetHouseState } = await import('../src/v13-issue.js');
const { applyPaidBodyIdempotency, openAiFailurePayload, PAID_REFUND_MESSAGE, registerOpenAIRoutes, setChatInferenceForTests } = await import('../src/openai-gateway.js');
const { challengeStore } = await import('../src/x402-adapter.js');
const { getActiveChallengeStore } = await import('../src/x402-durable-store.js');
const {
  abortUnfinishedPaidIdempotency,
  beginPaidIdempotency,
  defaultJournalPath,
  guardPaidFailure,
  malformedIdempotencyKey,
  paidIdempotencySlotsForTests,
  rememberPaidFailure,
  replayPaidIdempotency,
  resetPaidIdempotencyForTests,
  reloadPaidIdempotencyForTests,
  setPaidIdempotencyClockForTests,
  setPaidIdempotencyLimitsForTests,
  setSkipPaidOutcomeForTests,
} = await import('../src/paid-idempotency.js');

const USDC = '833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PAY_TO = '0x8453000000000000000000000000000000000001';
const PAYER_A = `0x${'5b'.repeat(20)}`;
const PAYER_B = `0x${'6c'.repeat(20)}`;
const PAYER_C = `0x${'7d'.repeat(20)}`;
const HOLD = 'Payment accepted. Receipt pending anchor. Do not pay again.';
const COLLECT = 'Payment collected; the receipt is not ready yet. Resending the same payment header may return it for a short time and never charges again. Do not pay again.';

function payHeader(from, extra = {}) {
  return Buffer.from(JSON.stringify({
    payload: { authorization: { from, ...(extra.nonce ? { nonce: extra.nonce } : {}) } },
    ...(extra.network ? { accepted: { network: extra.network } } : {}),
  })).toString('base64');
}

function chatReq(from, key, body, headerName = 'idempotency-key') {
  return {
    method: 'POST',
    path: '/v1/chat/completions',
    headers: {
      ...(key ? { [headerName]: key } : {}),
      'x-payment': payHeader(from),
    },
    body,
  };
}

function failure(ref) {
  return {
    status: 503,
    retryAfter: 1,
    body: {
      error: { code: 'intake_not_booked', type: 'server_error' },
      code: 'intake_not_booked',
      retryable: false,
      paid: true,
      payment_ref: ref,
    },
  };
}

test('a different payer, body, or expired copy does not replay or settle twice', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  try {
    const body = { messages: [{ role: 'user', content: 'one' }] };
    const other = { messages: [{ role: 'user', content: 'two' }] };
    const a = chatReq(PAYER_A, 'same-key', body);
    assert.equal(beginPaidIdempotency(a), null);
    assert.equal(rememberPaidFailure(a, failure('ref-a')), true);
    const again = replayPaidIdempotency(a);
    assert.ok(again);
    assert.equal(again.status, 503);
    assert.equal(again.body.payment_ref, 'ref-a');

    const b = chatReq(PAYER_B, 'same-key', body);
    assert.equal(replayPaidIdempotency(b), null);
    assert.equal(beginPaidIdempotency(b), null);
    assert.equal(rememberPaidFailure(b, failure('ref-b')), true);
    const bReplay = replayPaidIdempotency(b);
    assert.ok(bReplay);
    assert.equal(bReplay.body.payment_ref, 'ref-b');
    assert.equal(JSON.stringify(bReplay.body).includes('ref-a'), false);
    const ids = paidIdempotencySlotsForTests().map((row) => row.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length >= 2, true);

    const clash = replayPaidIdempotency(chatReq(PAYER_A, 'same-key', other));
    assert.equal(clash.status, 409);
    assert.equal(clash.body.code, 'idempotency_conflict');
    assert.equal(JSON.stringify(clash.body).includes('ref-a'), false);

    const alt = chatReq(PAYER_A, 'from-x-header', body, 'x-idempotency-key');
    assert.equal(beginPaidIdempotency(alt), null);
    assert.equal(rememberPaidFailure(alt, failure('ref-x')), true);
    assert.equal(replayPaidIdempotency(alt).body.payment_ref, 'ref-x');

    const fromBody = {
      method: 'POST',
      path: '/v1/responses',
      headers: { 'x-payment': payHeader(PAYER_A) },
      body: { idempotency_key: 'from-body', input: 'x' },
    };
    assert.equal(beginPaidIdempotency(fromBody), null);
    assert.equal(replayPaidIdempotency({
      ...fromBody,
      path: '/a2a-message',
    }).body.code, 'idempotency_conflict');

    setSkipPaidOutcomeForTests(true);
    const crash = chatReq(PAYER_A, 'crash-key', body);
    assert.equal(beginPaidIdempotency(crash), null);
    assert.equal(rememberPaidFailure(crash, failure('ref-crash')), false);
    setSkipPaidOutcomeForTests(false);
    const closed = replayPaidIdempotency(crash);
    assert.ok(closed);
    assert.equal(closed.status, 409);
    assert.equal(closed.body.code, 'payment_outcome_held');
    assert.equal(closed.body.error.code, 'payment_outcome_held');
    assert.equal(closed.body.paid, true);
    assert.equal(JSON.stringify(closed.body).includes('ref-crash'), false);

    const started = Date.now();
    setPaidIdempotencyClockForTests(() => started + 121_000);
    const stale = replayPaidIdempotency(a);
    assert.ok(stale);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'payment_outcome_held');
    assert.equal(stale.body.error.code, 'payment_outcome_held');
    assert.equal(stale.body.payment_ref, 'ref-a');
    assert.equal(JSON.stringify(stale.body).toLowerCase().includes(PAYER_A.toLowerCase()), false);
    setPaidIdempotencyClockForTests(() => started);
    reloadPaidIdempotencyForTests();
    assert.equal(replayPaidIdempotency(a).body.payment_ref, 'ref-a');
    assert.equal(existsSync(file), true);

    abortUnfinishedPaidIdempotency(chatReq(PAYER_A, 'fresh-ok', body));
    const ok = chatReq(PAYER_A, 'fresh-ok', body);
    assert.equal(beginPaidIdempotency(ok), null);
    assert.equal(abortUnfinishedPaidIdempotency(ok), true);
    assert.equal(beginPaidIdempotency(ok), null);

    resetPaidIdempotencyForTests();
    setPaidIdempotencyLimitsForTests({ maxEntries: 1 });
    assert.equal(beginPaidIdempotency(chatReq(PAYER_A, 'cap-a', body)), null);
    const full = beginPaidIdempotency(chatReq(PAYER_B, 'cap-b', body));
    assert.ok(full);
    assert.equal(full.status, 503);
    assert.equal(full.body.code, 'idempotency_unavailable');
    assert.equal(full.body.retryable, false);
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('paid idempotency slots fail closed, stay payer-scoped, and do not open from a refusal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paid-id-more-'));
  const file = join(dir, 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  const body = { messages: [{ role: 'user', content: 'one' }] };
  const headers = {};
  const res = { set(name, value) { headers[name] = value; } };
  try {
    const begun = chatReq(PAYER_A, 'persist-key', body);
    assert.equal(beginPaidIdempotency(begun), null);
    assert.equal(existsSync(file), true);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    reloadPaidIdempotencyForTests();
    const crashed = replayPaidIdempotency(begun);
    assert.ok(crashed);
    assert.equal(crashed.status, 409);
    assert.equal(crashed.body.code, 'payment_outcome_held');
    assert.equal(crashed.body.error.code, 'payment_outcome_held');

    resetPaidIdempotencyForTests();
    const race = chatReq(PAYER_A, 'race-key', body);
    assert.equal(beginPaidIdempotency(race), null);
    const second = beginPaidIdempotency(race);
    assert.ok(second);
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'payment_outcome_held');
    assert.equal(second.body.error.code, 'payment_outcome_held');
    assert.equal(paidIdempotencySlotsForTests().length, 1);

    resetPaidIdempotencyForTests();
    assert.equal(beginPaidIdempotency({
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'idempotency-key': 'no-payer' },
      body,
    }), null);
    assert.equal(beginPaidIdempotency({
      method: 'POST',
      path: '/v1/models',
      headers: { 'idempotency-key': 'wrong-route', 'x-payment': payHeader(PAYER_A) },
      body,
    }), null);
    assert.equal(paidIdempotencySlotsForTests().length, 0);

    const owed = chatReq(PAYER_A, 'owed-key', body);
    assert.equal(beginPaidIdempotency(owed), null);
    const owedBody = {
      status: 409,
      body: { error: { code: 'refund_owed', type: 'server_error' }, code: 'refund_owed' },
    };
    guardPaidFailure(owed, res, owedBody);
    assert.equal(headers['x-should-retry'], 'false');
    const owedReplay = replayPaidIdempotency(owed);
    assert.ok(owedReplay);
    assert.equal(owedReplay.body.code, 'refund_owed');

    const unsettled = chatReq(PAYER_A, 'unset-key', body);
    assert.equal(beginPaidIdempotency(unsettled), null);
    assert.equal(rememberPaidFailure(unsettled, {
      status: 409,
      body: { error: { code: 'not_settled', type: 'server_error' }, code: 'not_settled' },
    }), true);
    assert.equal(replayPaidIdempotency(unsettled).body.code, 'not_settled');

    const hold = chatReq(PAYER_A, 'hold-unit', body);
    assert.equal(beginPaidIdempotency(hold), null);
    assert.equal(rememberPaidFailure(hold, {
      status: 202,
      retryAfter: 30,
      body: {
        error: { code: 'pending_anchor', type: 'pending_anchor', message: HOLD },
        code: 'pending_anchor',
        message: HOLD,
        pending_id: 'pending-same',
        retryable: false,
      },
    }), true);
    const holdStart = Date.now();
    setPaidIdempotencyClockForTests(() => holdStart + 121_000);
    const heldLater = replayPaidIdempotency(hold);
    assert.equal(heldLater.status, 202);
    assert.equal(heldLater.body.pending_id, 'pending-same');
    assert.equal(heldLater.body.message, HOLD);
    setPaidIdempotencyClockForTests(() => holdStart + (24 * 60 * 60 * 1000) + 1);
    assert.equal(replayPaidIdempotency(hold), null);
    assert.equal(beginPaidIdempotency(hold), null);

    resetPaidIdempotencyForTests();
    setPaidIdempotencyClockForTests(() => Date.now());
    setPaidIdempotencyLimitsForTests({ maxBodyBytes: 250 });
    const capped = chatReq(PAYER_A, 'big-body', body);
    assert.equal(beginPaidIdempotency(capped), null);
    assert.equal(rememberPaidFailure(capped, {
      status: 503,
      body: {
        error: { code: 'intake_not_booked', type: 'server_error' },
        code: 'intake_not_booked',
        blob: 'x'.repeat(400),
        retryable: true,
      },
    }), true);
    const cappedReplay = replayPaidIdempotency(capped);
    assert.ok(cappedReplay);
    assert.equal(cappedReplay.body.code, 'intake_not_booked');
    assert.equal(cappedReplay.body.retryable, false);
    assert.equal(JSON.stringify(cappedReplay.body).includes('xxx'), false);

    resetPaidIdempotencyForTests();
    setPaidIdempotencyLimitsForTests({ maxPerPayer: 1, maxEntries: 10 });
    assert.equal(beginPaidIdempotency(chatReq(PAYER_A, 'payer-cap', body)), null);
    const payerFull = beginPaidIdempotency(chatReq(PAYER_A, 'payer-cap-2', body));
    assert.ok(payerFull);
    assert.equal(payerFull.status, 503);
    assert.equal(payerFull.body.code, 'idempotency_unavailable');
    assert.equal(beginPaidIdempotency(chatReq(PAYER_B, 'payer-other', body)), null);

    resetPaidIdempotencyForTests();
    setPaidIdempotencyLimitsForTests({ maxEntries: 1 });
    assert.equal(beginPaidIdempotency(chatReq(PAYER_A, 'expire-cap', body)), null);
    const filledAt = Date.now();
    setPaidIdempotencyClockForTests(() => filledAt + (24 * 60 * 60 * 1000) + 1);
    assert.equal(beginPaidIdempotency(chatReq(PAYER_B, 'after-expiry', body)), null);

    resetPaidIdempotencyForTests();
    setPaidIdempotencyClockForTests(() => Date.now());
    for (let i = 0; i < 300; i += 1) {
      guardPaidFailure(chatReq(PAYER_A, `forged-${i}`, body), res, {
        status: 409,
        body: { error: { code: 'payment_replayed', type: 'payment_required' }, code: 'payment_replayed' },
      });
    }
    assert.equal(paidIdempotencySlotsForTests().length, 0);
    assert.equal(beginPaidIdempotency(chatReq(PAYER_B, 'after-forged', body)), null);

    resetPaidIdempotencyForTests();
    writeFileSync(file, '{');
    reloadPaidIdempotencyForTests();
    const refused = beginPaidIdempotency(chatReq(PAYER_A, 'corrupt-key', body));
    assert.ok(refused);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.code, 'idempotency_unavailable');
    const aside = readdirSync(dir).find((name) => name.startsWith('journal.json.corrupt-'));
    assert.equal(typeof aside, 'string');
    assert.equal(readFileSync(join(dir, aside), 'utf8'), '{');
    assert.equal(existsSync(file), false);
    reloadPaidIdempotencyForTests();
    const stillCorrupt = beginPaidIdempotency(chatReq(PAYER_A, 'corrupt-again', body));
    assert.ok(stillCorrupt);
    assert.equal(stillCorrupt.status, 503);
    assert.equal(stillCorrupt.body.code, 'idempotency_unavailable');
    unlinkSync(join(dir, aside));
    reloadPaidIdempotencyForTests();
    assert.equal(beginPaidIdempotency(chatReq(PAYER_A, 'corrupt-key', body)), null);

    resetPaidIdempotencyForTests();
    const blocked = join(dir, 'not-a-directory');
    writeFileSync(blocked, 'x');
    process.env.CHIT_PAID_IDEMPOTENCY_FILE = join(blocked, 'journal.json');
    const unwritable = beginPaidIdempotency(chatReq(PAYER_A, 'unwritable', body));
    assert.ok(unwritable);
    assert.equal(unwritable.status, 503);
    assert.equal(unwritable.body.code, 'idempotency_unavailable');
    assert.equal(paidIdempotencySlotsForTests().length, 0);
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('openAiFailurePayload marks a guarded payment failure retryable false', () => {
  const payload = openAiFailurePayload({ code: 'payment_replayed', reason: 'payment_replayed' });
  assert.equal(payload.body.retryable, false);
  assert.equal(payload.body.error.code, 'payment_replayed');
});

test('a forged request cannot fill or drop another payer in-flight slot', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-stamp-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  try {
    const body = { messages: [{ role: 'user', content: 'stamp' }] };
    const victim = chatReq(PAYER_A, 'stamp-key', body);
    assert.equal(beginPaidIdempotency(victim), null);
    const forged = chatReq(PAYER_A, 'stamp-key', body);
    assert.equal(rememberPaidFailure(forged, {
      status: 409,
      body: { error: { code: 'payment_replayed', type: 'payment_required' }, code: 'payment_replayed' },
    }), false);
    assert.equal(abortUnfinishedPaidIdempotency(forged), false);
    assert.equal(rememberPaidFailure(victim, failure('ref-real')), true);
    const stored = replayPaidIdempotency(victim);
    assert.ok(stored);
    assert.equal(stored.body.payment_ref, 'ref-real');
    assert.equal(abortUnfinishedPaidIdempotency(victim), false);
    assert.equal(replayPaidIdempotency(victim).body.payment_ref, 'ref-real');
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('a held replay carries the authorization nonce and not the payer', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-nonce-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  try {
    const nonce = `0x${'ab'.repeat(32)}`;
    const body = { messages: [{ role: 'user', content: 'nonce' }] };
    const req = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'idempotency-key': 'nonce-key',
        'x-payment': payHeader(PAYER_A, { nonce, network: 'base' }),
      },
      body,
    };
    assert.equal(beginPaidIdempotency(req), null);
    reloadPaidIdempotencyForTests();
    const held = replayPaidIdempotency(req);
    assert.ok(held);
    assert.equal(held.status, 409);
    assert.equal(held.body.code, 'payment_outcome_held');
    assert.equal(held.body.error.code, 'payment_outcome_held');
    assert.equal(held.body.authorization_nonce, nonce);
    assert.equal(held.body.network, 'base');
    assert.equal(JSON.stringify(held.body).toLowerCase().includes(PAYER_A.toLowerCase()), false);

    const loose = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'idempotency-key': 'loose-key',
        'x-payment': payHeader(PAYER_A, { nonce: 'not-a-nonce', network: 'not-a-chain' }),
      },
      body,
    };
    assert.equal(beginPaidIdempotency(loose), null);
    const looseHeld = replayPaidIdempotency(loose);
    assert.equal(looseHeld.body.code, 'payment_outcome_held');
    assert.equal(looseHeld.body.authorization_nonce, undefined);
    assert.equal(looseHeld.body.network, undefined);
    assert.equal(JSON.stringify(looseHeld.body).includes('not-a-nonce'), false);
    assert.equal(JSON.stringify(looseHeld.body).includes('not-a-chain'), false);
    assert.equal(malformedIdempotencyKey({ headers: {}, body: {} }), null);
    assert.equal(malformedIdempotencyKey({ headers: { 'idempotency-key': 'ok-key' }, body: {} }), null);
    const bad = malformedIdempotencyKey({ headers: { 'idempotency-key': 'bad key' }, body: {} });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_idempotency_key');
    assert.equal(bad.body.error.code, 'invalid_idempotency_key');
    const long = malformedIdempotencyKey({ headers: {}, body: { idempotency_key: 'k'.repeat(201) } });
    assert.equal(long.status, 400);
    assert.equal(long.body.code, 'invalid_idempotency_key');
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('an empty Idempotency-Key falls through to X-Idempotency-Key and a number is refused', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-key-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  try {
    const body = { messages: [{ role: 'user', content: 'key' }] };
    const both = chatReq(PAYER_A, 'valid-x', body, 'x-idempotency-key');
    both.headers['idempotency-key'] = '';
    assert.equal(malformedIdempotencyKey(both), null);
    assert.equal(beginPaidIdempotency(both), null);
    assert.equal(rememberPaidFailure(both, failure('ref-x')), true);
    const onlyX = chatReq(PAYER_A, 'valid-x', body, 'x-idempotency-key');
    assert.equal(replayPaidIdempotency(onlyX).body.payment_ref, 'ref-x');

    const numeric = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'x-payment': payHeader(PAYER_A) },
      body: { ...body, idempotency_key: 12345 },
    };
    let refused;
    assert.doesNotThrow(() => { refused = malformedIdempotencyKey(numeric); });
    assert.ok(refused);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'invalid_idempotency_key');
    assert.equal(refused.body.error.code, 'invalid_idempotency_key');
    assert.equal(beginPaidIdempotency(numeric), null);
    assert.equal(paidIdempotencySlotsForTests().length, 1);
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('the first non-empty key wins and the validator matches the slot', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-order-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  try {
    const body = { messages: [{ role: 'user', content: 'order' }], idempotency_key: 'from-body' };
    const ranked = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'idempotency-key': 'from-header',
        'x-idempotency-key': 'from-x',
        'x-payment': payHeader(PAYER_A),
      },
      body,
    };
    assert.equal(malformedIdempotencyKey(ranked), null);
    assert.equal(beginPaidIdempotency(ranked), null);
    assert.equal(rememberPaidFailure(ranked, failure('ref-header')), true);
    const byHeader = replayPaidIdempotency({
      ...ranked,
      headers: { 'idempotency-key': 'from-header', 'x-payment': payHeader(PAYER_A) },
    });
    assert.ok(byHeader);
    assert.equal(byHeader.body.payment_ref, 'ref-header');
    assert.equal(replayPaidIdempotency({
      ...ranked,
      headers: { 'x-idempotency-key': 'from-x', 'x-payment': payHeader(PAYER_A) },
    }), null);

    const xBody = { messages: [{ role: 'user', content: 'order-x' }], idempotency_key: 'from-body-2' };
    const xFirst = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'idempotency-key': '',
        'x-idempotency-key': 'from-x-2',
        'x-payment': payHeader(PAYER_A),
      },
      body: xBody,
    };
    assert.equal(malformedIdempotencyKey(xFirst), null);
    assert.equal(beginPaidIdempotency(xFirst), null);
    assert.equal(rememberPaidFailure(xFirst, failure('ref-x-2')), true);
    const byX = replayPaidIdempotency({
      ...xFirst,
      headers: { 'x-idempotency-key': 'from-x-2', 'x-payment': payHeader(PAYER_A) },
    });
    assert.ok(byX);
    assert.equal(byX.body.payment_ref, 'ref-x-2');
    assert.equal(replayPaidIdempotency({
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'x-payment': payHeader(PAYER_A) },
      body: xBody,
    }), null);

    const onlyBody = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'x-payment': payHeader(PAYER_A) },
      body: { messages: [{ role: 'user', content: 'only-body' }], idempotency_key: 'only-body' },
    };
    assert.equal(malformedIdempotencyKey(onlyBody), null);
    assert.equal(beginPaidIdempotency(onlyBody), null);
    assert.equal(rememberPaidFailure(onlyBody, failure('ref-only-body')), true);
    const bodyReplay = replayPaidIdempotency(onlyBody);
    assert.ok(bodyReplay);
    assert.equal(bodyReplay.body.payment_ref, 'ref-only-body');

    const hidden = {
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        'idempotency-key': '   ',
        'x-idempotency-key': 'visible-x',
        'x-payment': payHeader(PAYER_A),
      },
      body: { messages: [{ role: 'user', content: 'spaces' }] },
    };
    let hiddenDecision;
    assert.doesNotThrow(() => { hiddenDecision = malformedIdempotencyKey(hidden); });
    assert.ok(hiddenDecision);
    assert.equal(hiddenDecision.status, 400);
    assert.equal(hiddenDecision.body.code, 'invalid_idempotency_key');
    const visible = chatReq(PAYER_A, 'visible-x', hidden.body, 'x-idempotency-key');
    assert.equal(beginPaidIdempotency(visible), null);
    assert.equal(rememberPaidFailure(visible, failure('ref-visible')), true);
    assert.equal(beginPaidIdempotency(hidden), null);
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('a held nonce is 0x plus 64 hex and the network is Base', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-facts-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  const payment = (nonce, network) => Buffer.from(JSON.stringify({
    payload: { authorization: { from: PAYER_A, ...(nonce !== undefined ? { nonce } : {}) } },
    ...(network !== undefined ? { accepted: { network } } : {}),
  })).toString('base64');
  const call = (key, nonce, network) => ({
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { 'idempotency-key': key, 'x-payment': payment(nonce, network) },
    body: { messages: [{ role: 'user', content: 'facts' }] },
  });
  const accept = (key, nonce, network, echoedNonce, echoedNetwork) => {
    const req = call(key, nonce, network);
    assert.equal(beginPaidIdempotency(req), null);
    const held = replayPaidIdempotency(req);
    assert.ok(held);
    assert.equal(held.body.authorization_nonce, echoedNonce);
    assert.equal(held.body.network, echoedNetwork);
    const stored = readFileSync(file, 'utf8');
    assert.equal(stored.includes(echoedNonce), true);
    assert.equal(stored.includes(`"network":"${echoedNetwork}"`), true);
  };
  const reject = (key, nonce, network) => {
    const req = call(key, nonce, network);
    assert.equal(beginPaidIdempotency(req), null);
    const held = replayPaidIdempotency(req);
    assert.ok(held);
    assert.equal(held.body.authorization_nonce, undefined);
    assert.equal(held.body.network, undefined);
    const stored = readFileSync(file, 'utf8');
    if (typeof nonce === 'string' && nonce.length > 0) assert.equal(stored.includes(nonce), false);
    if (typeof network === 'string' && network.length > 0) assert.equal(stored.includes(network), false);
  };
  try {
    const lower = `0x${'ab'.repeat(32)}`;
    const upper = `0x${'AB'.repeat(32)}`;
    accept('nonce-lower', lower, 'base', lower, 'base');
    accept('nonce-upper', upper, 'base-sepolia', upper, 'base-sepolia');
    accept('nonce-caip', lower, 'eip155:8453', lower, 'base');
    accept('nonce-caip-sep', upper, 'eip155:84532', upper, 'base-sepolia');
    accept('nonce-case', lower, 'BASE', lower, 'base');
    reject('nonce-63', `0x${'1'.repeat(63)}`, 'solana');
    reject('nonce-65', `0x${'2'.repeat(65)}`, 'ethereum');
    reject('nonce-noprefix', '3'.repeat(64), 'base ');
    reject('nonce-0X', `0X${'4'.repeat(64)}`, 'base-goerli');
    reject('nonce-nonhex', `0x${'g'.repeat(64)}`, 'eip155:1');
    const stored = readFileSync(file, 'utf8');
    assert.equal(stored.includes('eip155:8453'), false);
    assert.equal(stored.includes('eip155:84532'), false);
    assert.equal(stored.includes('solana'), false);
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('a 200 with payment_ref is not stored and the refund message needs payment_ref', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-body-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  const res = { set() {} };
  try {
    const chat = { messages: [{ role: 'user', content: 'body' }] };
    const done = chatReq(PAYER_A, 'done-key', chat);
    assert.equal(beginPaidIdempotency(done), null);
    const okBody = {
      payment_ref: 'ref-200',
      error: { code: 'inference_failed', message: 'done' },
      code: 'inference_failed',
    };
    applyPaidBodyIdempotency(done, res, 200, okBody);
    assert.equal(okBody.error.message, 'done');
    assert.equal(replayPaidIdempotency(done), null);

    const bare = chatReq(PAYER_A, 'bare-key', chat);
    assert.equal(beginPaidIdempotency(bare), null);
    const bareBody = {
      error: { code: 'inference_failed', message: 'keep me' },
      code: 'inference_failed',
    };
    applyPaidBodyIdempotency(bare, res, 503, bareBody);
    assert.equal(bareBody.error.message, 'keep me');
    assert.equal(replayPaidIdempotency(bare), null);

    const owed = chatReq(PAYER_A, 'owed-msg', chat);
    assert.equal(beginPaidIdempotency(owed), null);
    const owedBody = {
      payment_ref: 'ref-owed',
      error: { code: 'inference_failed', message: 'old' },
      code: 'inference_failed',
    };
    applyPaidBodyIdempotency(owed, res, 503, owedBody);
    assert.equal(owedBody.error.message, PAID_REFUND_MESSAGE);
    assert.equal(owedBody.retryable, false);
    assert.equal(replayPaidIdempotency(owed).body.payment_ref, 'ref-owed');
  } finally {
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
  }
});

test('the journal file is fsynced before rename and the directory is the gateway data dir', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'paid-id-fsync-')), 'journal.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = file;
  resetPaidIdempotencyForTests();
  const order = [];
  const origFsync = fs.fsyncSync;
  const origRename = fs.renameSync;
  fs.fsyncSync = (fd) => {
    let name = '';
    try { name = fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { name = ''; }
    order.push(String(name).endsWith('.tmp') ? 'fsync-tmp' : 'fsync-other');
    return origFsync(fd);
  };
  fs.renameSync = (from, to) => {
    order.push(String(from).endsWith('.tmp') ? 'rename-tmp' : 'rename-other');
    return origRename(from, to);
  };
  const away = mkdtempSync(join(tmpdir(), 'paid-cwd-'));
  const prevCwd = process.cwd();
  try {
    const body = { messages: [{ role: 'user', content: 'fsync' }] };
    assert.equal(beginPaidIdempotency(chatReq(PAYER_A, 'fsync-key', body)), null);
    const fileFsync = order.indexOf('fsync-tmp');
    const rename = order.indexOf('rename-tmp');
    assert.equal(fileFsync >= 0, true);
    assert.equal(rename > fileFsync, true);
    process.chdir(away);
    assert.equal(
      defaultJournalPath(),
      resolve(fileURLToPath(new URL('..', import.meta.url)), 'data', 'paid-idempotency.json'),
    );
  } finally {
    fs.fsyncSync = origFsync;
    fs.renameSync = origRename;
    process.chdir(prevCwd);
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    rmSync(away, { recursive: true, force: true });
  }
});

test('the gateway journal and a corrupt aside are gitignored', () => {
  const repo = join(fileURLToPath(new URL('.', import.meta.url)), '../../..');
  const result = spawnSync('git', ['check-ignore', '-v',
    'services/gateway/data/paid-idempotency.json',
    'services/gateway/data/paid-idempotency.json.corrupt-1',
  ], { cwd: repo, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

function listenLocal(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function flagsOn() {
  return {
    CHIT_V13_ISSUANCE: 'true',
    CHIT_V13_MAINNET_SEALER: 'true',
    CHIT_V13_STORE: 'true',
    CHIT_CHECKPOINT_KMS_KEY_ID: 'alias/test-checkpoint',
    CHIT_CHECKPOINT_KMS_REGION: 'us-east-2',
    CHIT_CHECKPOINT_ADDRESS: MAINNET_CHECKPOINT,
    CHIT_CHECKPOINT_MAX_FEE_PER_GAS: '10',
  };
}

function holdIntake(dir, name = 'h') {
  const releaseFile = join(dir, 'release-hold');
  try { unlinkSync(releaseFile); } catch { /* the next hold waits for a new file */ }
  const barrier = join(dir, `barrier-${name}-${process.pid}-${Date.now()}`);
  const child = spawn(process.execPath, [
    fileURLToPath(new URL('./helpers/intake-race-child.mjs', import.meta.url)),
    'hold', dir, 'h', barrier, '0',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    child,
    ready: new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const tick = () => {
        if (existsSync(`${barrier}.held`)) return resolve();
        if (Date.now() > deadline) return reject(new Error('hold did not start'));
        setTimeout(tick, 5);
      };
      tick();
    }),
    release() {
      writeFileSync(releaseFile, '1');
      return new Promise((resolve) => {
        if (child.exitCode != null) return resolve();
        child.once('exit', () => resolve());
      });
    },
  };
}

test('T-ID1 to T-ID10 paid chat does not settle a second authorization', async () => {
  const payerA = PAYER_A;
  const root = mkdtempSync(join(tmpdir(), 'paid-id-http-'));
  const fileDir = join(root, 'not-a-dir');
  writeFileSync(fileDir, 'x');
  const book = {
    id: 'aa'.repeat(32),
    token: 'book-token',
    bookPk: new Uint8Array(32).fill(7),
    wallets: [payerA.toLowerCase(), PAYER_B.toLowerCase()],
  };
  const storeDir = join(root, 'store');
  mkdirSync(storeDir, { mode: 0o700 });
  chmodSync(storeDir, 0o700);
  const store = openStore(storeDir, { books: [book] });
  chmodSync(store.dir, 0o700);
  const journal = join(root, 'paid-idempotency.json');
  process.env.CHIT_PAID_IDEMPOTENCY_FILE = journal;
  resetPaidIdempotencyForTests();
  const flagPrev = {};
  for (const name of Object.keys(flagsOn())) flagPrev[name] = process.env[name];
  Object.assign(process.env, flagsOn());

  let settles = 0;
  let quoted = '2000';
  let spendChallengeOnVerify = false;
  let hideReceipt = false;
  const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const topicAddr = (addr) => `0x${addr.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
  const hex256 = (dec) => `0x${BigInt(dec).toString(16).padStart(64, '0')}`;
  const fac = await listenLocal((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (String(req.url || '').endsWith('/settle')) settles += 1;
      if (spendChallengeOnVerify && String(req.url || '').endsWith('/verify')) {
        try {
          const sent = JSON.parse(body || '{}');
          const nonce = sent.expected?.nonce;
          if (nonce) {
            for (const store of [getActiveChallengeStore(), challengeStore]) {
              if (store && typeof store.markSpent === 'function') store.markSpent(nonce);
            }
          }
        } catch { /* the header is still verified */ }
      }
      let payer = payerA;
      try {
        const sent = JSON.parse(body || '{}');
        const decoded = JSON.parse(Buffer.from(sent.payment, 'base64').toString('utf8'));
        const from = decoded?.payload?.authorization?.from;
        if (typeof from === 'string' && /^0x[0-9a-fA-F]{40}$/.test(from)) payer = from;
      } catch { /* the header is the authority when the body is not that shape */ }
      const txRef = `0x${createHash('sha256').update(`tx-${settles}-${payer}`).digest('hex')}`;
      const payload = String(req.url || '').endsWith('/verify')
        ? { isValid: true, valid: true, payer }
        : { success: true, settled: true, transaction: txRef, txRef, network: 'base', payer };
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(payload));
    });
  });
  const rpc = await listenLocal((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { parsed = {}; }
      const which = parsed.params?.[0];
      const block = {
        number: which === 'finalized' ? '0x10' : (which || '0x10'),
        timestamp: '0x6553f000',
        hash: `0x${'ab'.repeat(32)}`,
      };
      const receipt = {
        status: '0x1',
        blockNumber: '0x10',
        blockHash: `0x${'ab'.repeat(32)}`,
        transactionIndex: '0x1',
        logs: [{
          address: `0x${USDC}`,
          topics: [transferTopic, topicAddr(PAYER_A), topicAddr(PAY_TO)],
          data: hex256(quoted),
          logIndex: '0x0',
        }],
      };
      const result = parsed.method === 'eth_getTransactionReceipt'
        ? (hideReceipt ? null : receipt)
        : block;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id || 1, result }));
    });
  });
  const { default: config } = await import('../src/config.js');
  const { installEchoChainReader, clearChainReaderForTests } = await import('../src/x402-chain.js');
  const express = (await import('express')).default;
  const prev = {
    enabled: config.x402.enabled,
    network: config.x402.network,
    payTo: config.x402.payTo,
    gatewayUrl: config.x402.gatewayUrl,
    facilitatorProvider: config.x402.facilitatorProvider,
    baseRpcUrl: config.x402.baseRpcUrl,
    apiKey: config.x402.apiKey,
  };
  config.x402.enabled = true;
  config.x402.network = 'base';
  config.x402.payTo = PAY_TO;
  config.x402.gatewayUrl = fac.url;
  config.x402.facilitatorProvider = 'zan';
  config.x402.baseRpcUrl = rpc.url;
  config.x402.apiKey = 'testkey';
  installEchoChainReader();
  const runtime = {
    store,
    dir: store.dir,
    client: { async send() { return {}; } },
    send: async () => '0x1',
    caller: { bookId: book.id, token: book.token },
  };
  setV13Runtime(runtime);
  let server;
  const holds = [];
  try {
    const app = express();
    app.use(express.json());
    registerOpenAIRoutes(app, {
      rateLimit: (_req, _res, next) => next(),
      authenticate: (_req, _res, next) => next(),
      isAuthorised: () => false,
    });
    server = await new Promise((resolve) => {
      const started = app.listen(0, '127.0.0.1', () => resolve(started));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    let authN = 0;
    const headerFor = (from) => {
      authN += 1;
      const nonce = `0x${createHash('sha256').update(`auth-${from}-${authN}`).digest('hex')}`;
      return Buffer.from(JSON.stringify({
        x402Version: 1,
        payload: {
          signature: `0x${'11'.repeat(65)}`,
          authorization: {
            from,
            to: PAY_TO,
            value: '1000000000000',
            validAfter: '0',
            validBefore: String(Math.floor(Date.now() / 1000) + 3600),
            nonce,
          },
        },
        accepted: { asset: `0x${USDC}` },
      })).toString('base64');
    };
    const post = async (body, headers) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = {};
      try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
      return {
        status: res.status,
        body: parsed,
        text,
        retry: res.headers.get('x-should-retry'),
        retryAfter: res.headers.get('retry-after'),
      };
    };
    const challenge = async (body, key) => {
      const unpaid = await post(body, key ? { 'idempotency-key': key } : {});
      assert.equal(unpaid.status, 402, JSON.stringify(unpaid.body));
      const accept = unpaid.body.accepts[0];
      if (accept.maxAmountRequired) quoted = String(accept.maxAmountRequired);
      else if (accept.amount) quoted = String(accept.amount);
      return accept.extra.nonce;
    };
    const pay = async (body, from, key, extra = {}) => {
      const nonce = extra.nonce || await challenge(body, key);
      const headers = {
        'x-payment': extra.payment || headerFor(from),
        'x-payment-nonce': nonce,
      };
      if (key) headers['idempotency-key'] = key;
      const settledBefore = settles;
      const res = await post(body, headers);
      return { ...res, settledBefore, nonce, payment: headers['x-payment'] };
    };

    const chat = {
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'anchor hold' }],
      max_tokens: 8,
    };

    setChatInferenceForTests(() => ({
      content: 'ok',
      provider: 'theta-edgecloud',
      mock: false,
      raw: {},
    }));
    const beforeModels = settles;
    const models = await fetch(`${base}/v1/models`);
    assert.equal(models.status, 200);
    assert.equal(settles, beforeModels);
    const badKey = await post(chat, { 'idempotency-key': 'bad key', 'x-payment': 'not-a-payment' });
    assert.equal(badKey.status, 400, JSON.stringify(badKey.body));
    assert.equal(badKey.body.code, 'invalid_idempotency_key');
    assert.equal(badKey.body.error.code, 'invalid_idempotency_key');
    const longKey = await post(chat, { 'idempotency-key': 'k'.repeat(201) });
    assert.equal(longKey.status, 400, JSON.stringify(longKey.body));
    assert.equal(longKey.body.code, 'invalid_idempotency_key');
    assert.equal(settles, beforeModels);

    const held = await pay(chat, payerA, 'hold-key');
    assert.equal(held.status, 202, JSON.stringify(held.body));
    assert.equal(held.body.error.type, 'pending_anchor');
    assert.equal(held.body.error.code, 'pending_anchor');
    assert.equal(held.body.retryable, false);
    assert.equal(held.body.message, HOLD);
    assert.equal(held.body.error.message, HOLD);
    assert.equal(typeof held.body.pending_id, 'string');
    assert.equal(typeof held.body.verify_url, 'string');
    assert.equal(held.retryAfter, '30');
    assert.equal(held.retry, 'false');
    assert.equal(settles, 1);

    hideReceipt = true;
    const parkedMiss = await post(chat, {
      'x-payment': held.payment,
      'x-payment-nonce': held.nonce,
    });
    hideReceipt = false;
    assert.equal(parkedMiss.status, 503, JSON.stringify(parkedMiss.body));
    assert.equal(parkedMiss.body.code, 'intake_not_booked');
    assert.equal(parkedMiss.body.message, COLLECT);
    assert.equal(parkedMiss.body.error.message, COLLECT);
    assert.equal(parkedMiss.body.retryable, false);
    assert.equal(parkedMiss.body.paid, true);
    assert.equal(settles, 1);

    const same = await pay(chat, payerA, 'hold-key', { nonce: held.nonce, payment: held.payment });
    assert.equal(same.status, 202, JSON.stringify(same.body));
    assert.equal(same.body.pending_id, held.body.pending_id);
    assert.equal(same.retry, 'false');
    assert.equal(settles, 1);
    const sameNoKey = await post(chat, {
      'x-payment': held.payment,
      'x-payment-nonce': held.nonce,
    });
    assert.equal(sameNoKey.status, 202, JSON.stringify(sameNoKey.body));
    assert.equal(sameNoKey.retry, 'false');
    assert.equal(settles, 1);

    const replayedNonce = await challenge(chat, 'hold-key');
    const replayed = await pay(chat, payerA, 'hold-key', { nonce: replayedNonce, payment: held.payment });
    assert.equal(replayed.status, 409, JSON.stringify(replayed.body));
    assert.equal(replayed.body.code || replayed.body.error?.code, 'payment_replayed');
    assert.equal(replayed.retry, 'false');
    assert.equal(settles, 1);
    const freshAuth = await pay(chat, payerA, 'hold-key');
    assert.equal(freshAuth.status, 202, JSON.stringify(freshAuth.body));
    assert.equal(freshAuth.body.pending_id, held.body.pending_id);
    assert.equal(freshAuth.body.error.message, HOLD);
    assert.equal(freshAuth.retry, 'false');
    assert.equal(settles, 1);
    const freshLate = [getActiveChallengeStore(), challengeStore].some((store) => (
      store && typeof store.findLate === 'function' && store.findLate({ nonce: freshAuth.nonce })
    ));
    assert.equal(freshLate, false);
    const agedAt = Date.now();
    setPaidIdempotencyClockForTests(() => agedAt + 121_000);
    const agedHold = await pay(chat, payerA, 'hold-key');
    assert.equal(agedHold.status, 202, JSON.stringify(agedHold.body));
    assert.equal(agedHold.body.pending_id, held.body.pending_id);
    assert.equal(agedHold.body.message, HOLD);
    assert.equal(settles, 1);
    setPaidIdempotencyClockForTests(() => Date.now());

    const bookedChat = {
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'intake busy' }],
      max_tokens: 8,
    };
    const lock = holdIntake(store.dir);
    holds.push(lock);
    await lock.ready;
    const busy = await pay(bookedChat, payerA, 'busy-key');
    await lock.release();
    assert.equal(busy.status, 503, JSON.stringify(busy.body));
    assert.equal(busy.body.code, 'intake_not_booked');
    assert.equal(busy.body.message, COLLECT);
    assert.equal(busy.body.error.message, COLLECT);
    assert.equal(busy.body.retryable, false);
    assert.equal(busy.body.paid, true);
    assert.equal(busy.retry, 'false');
    assert.equal(settles, 2);
    const busyRetry = await pay(bookedChat, payerA, 'busy-key');
    assert.equal(busyRetry.status, 503, JSON.stringify(busyRetry.body));
    assert.equal(busyRetry.body.code, 'intake_not_booked');
    assert.equal(busyRetry.body.payment_ref, busy.body.payment_ref);
    assert.equal(busyRetry.retry, 'false');
    assert.equal(settles, 2);
    const lateLeft = [getActiveChallengeStore(), challengeStore].some((store) => (
      store && typeof store.findLate === 'function' && store.findLate({ nonce: busyRetry.nonce })
    ));
    assert.equal(lateLeft, false);
    const resent = await pay(bookedChat, payerA, 'busy-key', { nonce: busyRetry.nonce, payment: busyRetry.payment });
    assert.equal(resent.status, 503, JSON.stringify(resent.body));
    assert.equal(resent.body.code || resent.body.error?.code, 'intake_not_booked');
    assert.notEqual(resent.body.code || resent.body.error?.code, 'payment_in_flight');
    assert.equal(settles, 2);

    const clash = await pay({
      ...bookedChat,
      messages: [{ role: 'user', content: 'different body' }],
    }, payerA, 'busy-key');
    assert.equal(clash.status, 409, JSON.stringify(clash.body));
    assert.equal(clash.body.code, 'idempotency_conflict');
    assert.equal(JSON.stringify(clash.body).includes(busy.body.payment_ref), false);
    assert.equal(settles, 2);

    const other = await pay(bookedChat, PAYER_B, 'busy-key');
    assert.equal(settles, 3);
    assert.notEqual(other.body.payment_ref, busy.body.payment_ref);
    assert.equal(JSON.stringify(other.body).includes(busy.body.payment_ref), false);

    const intakeDir = store.dir;
    store.dir = fileDir;
    const down = await pay(chat, payerA, 'down-key');
    assert.equal(down.status, 503, JSON.stringify(down.body));
    assert.equal(down.body.code, 'intake_unavailable');
    assert.equal(down.body.retryable, false);
    assert.equal(down.body.paid, true);
    assert.equal(down.retry, 'false');
    const downSettles = settles;
    const downRetry = await pay(chat, payerA, 'down-key');
    assert.equal(downRetry.status, 503);
    assert.equal(downRetry.body.code, 'intake_unavailable');
    assert.equal(settles, downSettles);
    store.dir = intakeDir;
    runtime.dir = intakeDir;

    setSkipPaidOutcomeForTests(true);
    const crashLock = holdIntake(store.dir);
    holds.push(crashLock);
    await crashLock.ready;
    const crashed = await pay({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'crash before outcome' }],
      max_tokens: 8,
    }, payerA, 'crash-key');
    await crashLock.release();
    setSkipPaidOutcomeForTests(false);
    assert.equal(crashed.status, 503, JSON.stringify(crashed.body));
    assert.equal(crashed.body.code, 'intake_not_booked');
    const crashSettles = settles;
    const closed = await pay({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'crash before outcome' }],
      max_tokens: 8,
    }, payerA, 'crash-key');
    assert.equal(closed.status, 409, JSON.stringify(closed.body));
    assert.equal(closed.body.code, 'payment_outcome_held');
    assert.equal(closed.body.error.code, 'payment_outcome_held');
    assert.equal(closed.body.retryable, false);
    const crashedAuth = JSON.parse(Buffer.from(crashed.payment, 'base64').toString('utf8'));
    assert.equal(closed.body.authorization_nonce, crashedAuth.payload.authorization.nonce);
    assert.equal(JSON.stringify(closed.body).toLowerCase().includes(payerA.toLowerCase()), false);
    assert.equal(settles, crashSettles);

    const windowLock = holdIntake(store.dir);
    holds.push(windowLock);
    await windowLock.ready;
    const windowed = await pay({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'window' }],
      max_tokens: 8,
    }, payerA, 'window-key');
    await windowLock.release();
    assert.equal(windowed.status, 503, JSON.stringify(windowed.body));
    assert.equal(windowed.body.code, 'intake_not_booked');
    const windowSettles = settles;
    const marked = Date.now();
    setPaidIdempotencyClockForTests(() => marked + 121_000);
    const aged = await pay({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'window' }],
      max_tokens: 8,
    }, payerA, 'window-key');
    assert.equal(aged.status, 409, JSON.stringify(aged.body));
    assert.equal(aged.body.code, 'payment_outcome_held');
    assert.equal(aged.body.error.code, 'payment_outcome_held');
    assert.equal(aged.body.payment_ref, windowed.body.payment_ref);
    assert.equal(settles, windowSettles);
    setPaidIdempotencyClockForTests(() => marked);
    reloadPaidIdempotencyForTests();
    const restored = await pay({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'window' }],
      max_tokens: 8,
    }, payerA, 'window-key');
    assert.equal(restored.status, 503, JSON.stringify(restored.body));
    assert.equal(restored.body.code, 'intake_not_booked');
    assert.equal(restored.body.payment_ref, windowed.body.payment_ref);
    assert.equal(settles, windowSettles);

    const outsideBody = {
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'outside wallet' }],
      max_tokens: 8,
    };
    const outside = await pay(outsideBody, PAYER_C, 'outside-key');
    assert.equal(outside.status, 200, JSON.stringify(outside.body));
    assert.ok(Array.isArray(outside.body.choices) && outside.body.choices.length > 0);
    assert.notEqual(outside.body.code, 'pending_anchor');
    assert.equal(outside.body.pending_id, undefined);
    const outsideSettles = settles;
    const outsideAgain = await pay(outsideBody, PAYER_C, 'outside-key');
    assert.equal(outsideAgain.status, 200, JSON.stringify(outsideAgain.body));
    assert.ok(Array.isArray(outsideAgain.body.choices) && outsideAgain.body.choices.length > 0);
    assert.equal(settles, outsideSettles + 1);

    const inferBody = {
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'inference boom' }],
      max_tokens: 8,
    };
    setChatInferenceForTests(async () => {
      throw new Error('inference boom');
    });
    const failed = await pay(inferBody, PAYER_C, 'infer-key');
    assert.equal(failed.status, 503, JSON.stringify(failed.body));
    assert.equal(failed.body.error.code, 'inference_failed');
    assert.equal(failed.body.retryable, false);
    assert.equal(failed.body.error.message, 'Payment collected; refund owed. Do not pay again.');
    assert.equal(failed.retry, 'false');
    assert.equal(typeof failed.body.payment_ref, 'string');
    const inferSettles = settles;
    const failedAgain = await pay(inferBody, PAYER_C, 'infer-key');
    assert.equal(failedAgain.status, 503, JSON.stringify(failedAgain.body));
    assert.equal(failedAgain.retry, 'false');
    assert.equal(failedAgain.body.payment_ref, failed.body.payment_ref);
    assert.equal(settles, inferSettles);
    const unkeyed = await pay(inferBody, PAYER_C, null);
    assert.equal(unkeyed.status, 503, JSON.stringify(unkeyed.body));
    assert.equal(unkeyed.body.retryable, false);
    assert.equal(unkeyed.body.error.message, 'Payment collected; refund owed. Do not pay again.');
    assert.equal(unkeyed.retry, 'false');
    assert.equal(settles, inferSettles + 1);

    setChatInferenceForTests(async () => ({
      content: 'streamed',
      provider: 'theta-edgecloud',
      mock: false,
      resolvedModel: 'theta/qwen3',
      raw: {},
    }));
    const streamBody = {
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'stream once' }],
      max_tokens: 8,
      stream: true,
    };
    const streamed = await pay(streamBody, PAYER_C, 'stream-key');
    assert.equal(streamed.status, 200, streamed.text.slice(0, 200));
    const streamSettles = settles;
    const streamedAgain = await pay(streamBody, PAYER_C, 'stream-key');
    assert.equal(streamedAgain.status, 200, streamedAgain.text.slice(0, 200));
    assert.equal(settles, streamSettles + 1);
    setChatInferenceForTests(() => ({
      content: 'ok',
      provider: 'theta-edgecloud',
      mock: false,
      raw: {},
    }));

    const unsentBody = {
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'settle not sent' }],
      max_tokens: 8,
    };
    const unsentNonce = await challenge(unsentBody, 'unsent-key');
    const unsentBefore = settles;
    spendChallengeOnVerify = true;
    const unsentPayment = headerFor(PAYER_C);
    const unsent = await post(unsentBody, {
      'x-payment': unsentPayment,
      'x-payment-nonce': unsentNonce,
      'idempotency-key': 'unsent-key',
    });
    spendChallengeOnVerify = false;
    assert.equal(settles, unsentBefore);
    assert.notEqual(unsent.status, 200);
    const recovered = await pay(unsentBody, PAYER_C, 'unsent-key');
    assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
    assert.equal(settles, unsentBefore + 1);

    const slotsBeforeFlood = paidIdempotencySlotsForTests().length;
    const floodHeader = held.payment;
    for (let i = 0; i < 20; i += 1) {
      const nonce = await challenge(chat, `flood-${i}`);
      const flooded = await pay(chat, payerA, `flood-${i}`, { nonce, payment: floodHeader });
      assert.equal(flooded.status, 409, JSON.stringify(flooded.body));
      assert.equal(flooded.body.code || flooded.body.error?.code, 'payment_replayed');
    }
    assert.equal(paidIdempotencySlotsForTests().length, slotsBeforeFlood);
    const floodSettles = settles;
    const afterFlood = await pay({
      model: 'theta/qwen3',
      messages: [{ role: 'user', content: 'after flood' }],
      max_tokens: 8,
    }, PAYER_B, 'after-flood');
    assert.equal(afterFlood.status === 202 || afterFlood.status === 200, true, JSON.stringify(afterFlood.body));
    assert.equal(settles, floodSettles + 1);
  } finally {
    setChatInferenceForTests(null);
    setSkipPaidOutcomeForTests(false);
    setPaidIdempotencyClockForTests(null);
    resetPaidIdempotencyForTests();
    delete process.env.CHIT_PAID_IDEMPOTENCY_FILE;
    for (const name of Object.keys(flagPrev)) {
      if (flagPrev[name] == null) delete process.env[name];
      else process.env[name] = flagPrev[name];
    }
    for (const lock of holds) {
      try { lock.release(); } catch { /* already released */ }
      try { lock.child.kill(); } catch { /* already exited */ }
    }
    setV13Runtime(null);
    resetHouseState();
    clearChainReaderForTests();
    Object.assign(config.x402, prev);
    if (server) await new Promise((resolve) => server.close(resolve));
    await fac.close();
    await rpc.close();
    rmSync(root, { recursive: true, force: true });
  }
});
