/**
 * Offline unsettled-closure evaluator, schema, book projection, and summary.
 * Zero routes: this file only imports the pure module and JSON fixtures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SCHEMA_ID,
  CLOSURE_STATES,
  unsettledClosureEnabled,
  evaluateUnsettledClosure,
  validateClosureRow,
  validateClosureTransition,
  projectClosureRowForBook,
  summarizeClosureRows,
} from '../src/unsettled-closure.js';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./fixtures/unsettled-closure-vectors.json', import.meta.url), 'utf8'),
);

function assertExpected(actual, expected, id) {
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(actual[key], value, `${id}: ${key}`);
  }
}

test('SCHEMA_ID and CLOSURE_STATES are the v1 snake_case set', () => {
  assert.equal(SCHEMA_ID, 'chit402.unsettled_closure.v1');
  assert.deepEqual([...CLOSURE_STATES], [
    'settled',
    'expired_unsettled',
    'cancelled',
    'open',
    'could_not_be_checked',
  ]);
});

test('unsettledClosureEnabled is default-OFF and trims', () => {
  assert.equal(unsettledClosureEnabled({}), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: undefined }), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: '' }), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: 'false' }), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: '0' }), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: 'yes' }), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: 'true' }), true);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: '1' }), true);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: ' true ' }), true);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: ' 1' }), true);
});

test('worked fixture vectors and contrasts evaluate as specified', () => {
  assert.ok(Array.isArray(FIXTURE.evaluations) && FIXTURE.evaluations.length >= 16);
  const ids = FIXTURE.evaluations.map((row) => row.id);
  for (const required of [
    'vector-1-eip3009-exact-boundary',
    'vector-1-contrast-eip3009-still-open',
    'vector-2-permit2-exact-boundary',
    'vector-2-contrast-permit2-expired',
    'vector-3-solana-durable-nonce-open',
    'vector-3-contrast-durable-nonce-advanced-no-transfer',
    'vector-3-contrast-durable-nonce-advanced-with-transfer',
    'vector-4-wrong-domain-verifying-contract',
    'vector-4-contrast-chain-id-mismatch',
    'vector-4-contrast-solana-cluster-mismatch',
    'vector-4-contrast-range-incomplete',
    'vector-5-permit2-cross-token-nonce-reuse',
    'vector-5-contrast-consuming-tx-matches',
    'vector-5-contrast-smaller-amount',
    'vector-5-contrast-wrong-recipient',
    'vector-5-contrast-unordered-nonce-invalidation',
    'vector-5-contrast-nonce-bit-without-evidence',
  ]) {
    assert.ok(ids.includes(required), `missing fixture ${required}`);
  }
  for (const vector of FIXTURE.evaluations) {
    const actual = evaluateUnsettledClosure(vector.input);
    assertExpected(actual, vector.expected, vector.id);
  }
});

test('schema fixture rows accept or reject as specified', () => {
  for (const item of FIXTURE.schema_rows) {
    const result = validateClosureRow(item.row);
    assert.equal(result.ok, item.expected_ok, item.id);
    if (!item.expected_ok) assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
  }
});

test('schema rejects unknown method/state, mixed nonces, and durable expiry_applies', () => {
  const base = {
    schema: SCHEMA_ID,
    closure_id: 'c1',
    close_method: 'eip3009',
    state: 'open',
    closed: false,
    expiry_applies: true,
    boundary: { field: 'validBefore', comparison: 'finalized_block_timestamp >= validBefore', value: '1' },
    reason: null,
    authorization: { auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111' },
  };
  assert.equal(validateClosureRow(base).ok, true);
  assert.equal(validateClosureRow({ ...base, close_method: 'wire' }).ok, false);
  assert.equal(validateClosureRow({ ...base, state: 'pending' }).ok, false);
  assert.equal(validateClosureRow({
    ...base,
    authorization: { auth_nonce: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
  }).ok, false);
  assert.equal(validateClosureRow({
    ...base,
    authorization: {
      auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111',
      permit2_nonce: '1',
    },
  }).ok, false);
  assert.equal(validateClosureRow({
    ...base,
    close_method: 'permit2_signature_transfer',
    authorization: {
      auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111',
      permit2_nonce: '1',
    },
    domain: { token_contract: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    nonce_bit: 0,
  }).ok, false);
  assert.equal(validateClosureRow({
    schema: SCHEMA_ID,
    closure_id: 'sol-1',
    close_method: 'solana_recent_blockhash',
    state: 'open',
    closed: false,
    expiry_applies: true,
    boundary: {
      field: 'lastValidBlockHeight',
      comparison: 'finalized_block_height > lastValidBlockHeight || !isBlockhashValid',
      value: '10',
    },
    reason: null,
    authorization: { auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111' },
  }).ok, false);
  assert.equal(validateClosureRow({
    schema: SCHEMA_ID,
    closure_id: 'dur-1',
    close_method: 'solana_durable_nonce',
    state: 'open',
    closed: false,
    expiry_applies: true,
    boundary: {
      field: 'nonce_account_value',
      comparison: 'nonce_account_value == signed_nonce',
      value: 'n1',
    },
    reason: null,
    authorization: {},
  }).ok, false);
  assert.equal(validateClosureRow({
    schema: SCHEMA_ID,
    closure_id: 'p2-1',
    close_method: 'permit2_signature_transfer',
    state: 'settled',
    closed: true,
    expiry_applies: true,
    boundary: { field: 'deadline', comparison: 'finalized_block_timestamp > deadline', value: '1' },
    reason: null,
    nonce_bit: 1,
    domain: { token_contract: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    authorization: { permit2_nonce: '7' },
  }).ok, false);
});

test('terminal rows reject in-place rewrite and accept append-only supersedes', () => {
  const expired = {
    closure_id: 'row-expired',
    state: 'expired_unsettled',
    close_method: 'eip3009',
  };
  const rewrite = {
    closure_id: 'row-expired',
    state: 'cancelled',
    reason: 'late_cancel',
  };
  assert.equal(validateClosureTransition(expired, rewrite).ok, false);

  const cancelWithoutSupersedes = {
    closure_id: 'row-cancel-later',
    state: 'cancelled',
    reason: 'late_cancel',
  };
  assert.equal(validateClosureTransition(expired, cancelWithoutSupersedes).ok, false);

  const correction = {
    closure_id: 'row-correction',
    state: 'cancelled',
    supersedes: 'row-expired',
    reason: 'authorization_canceled_after_expiry_observed',
  };
  assert.equal(validateClosureTransition(expired, correction).ok, true);

  const missingReason = {
    closure_id: 'row-correction-2',
    state: 'cancelled',
    supersedes: 'row-expired',
    reason: '',
  };
  assert.equal(validateClosureTransition(expired, missingReason).ok, false);

  const open = { closure_id: 'row-open', state: 'open' };
  assert.equal(validateClosureTransition(open, { closure_id: 'row-open', state: 'settled' }).ok, true);
  const unchecked = { closure_id: 'row-unk', state: 'could_not_be_checked' };
  assert.equal(validateClosureTransition(unchecked, { closure_id: 'row-unk', state: 'expired_unsettled' }).ok, true);
});

test('projectClosureRowForBook strips payer without mutating the input', () => {
  const row = {
    schema: SCHEMA_ID,
    closure_id: 'book-1',
    close_method: 'eip3009',
    state: 'open',
    authorization: {
      payer: '0x1111111111111111111111111111111111111111',
      auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111',
      recipient: '0x2222222222222222222222222222222222222222',
    },
    payer_wallet: '0x1111111111111111111111111111111111111111',
  };
  const projected = projectClosureRowForBook(row);
  assert.equal(row.authorization.payer, '0x1111111111111111111111111111111111111111');
  assert.equal(row.payer_wallet, '0x1111111111111111111111111111111111111111');
  assert.equal(projected.authorization.payer, undefined);
  assert.equal(projected.payer_wallet, undefined);
  assert.equal(projected.authorization.recipient, row.authorization.recipient);
  assert.notEqual(projected, row);
  assert.notEqual(projected.authorization, row.authorization);
});

test('summarizeClosureRows folds supersedes chains and settled_after_open', () => {
  const rows = [
    { closure_id: 'a', attempt_id: 'att-1', state: 'open' },
    { closure_id: 'b', attempt_id: 'att-1', state: 'settled', supersedes: 'a', reason: 'transfer_finalized' },
    { closure_id: 'c', state: 'open' },
    { closure_id: 'd', state: 'could_not_be_checked' },
    { closure_id: 'e', state: 'expired_unsettled' },
    { closure_id: 'f', state: 'cancelled', supersedes: 'e', reason: 'corrected_cancel' },
    { closure_id: 'g', state: 'settled' },
  ];
  const summary = summarizeClosureRows(rows);
  assert.deepEqual(summary, {
    open: 1,
    expired_unsettled: 0,
    cancelled: 1,
    could_not_be_checked: 1,
    settled_after_open: 1,
  });
});

test('range and finality guards run before classification', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-1-eip3009-exact-boundary').input;
  const lateRange = evaluateUnsettledClosure({
    ...base,
    read_from_block: '22000010',
    earliest_required_block: '22000000',
  });
  assert.equal(lateRange.state, 'could_not_be_checked');
  assert.equal(lateRange.reason, 'range_starts_after_signing');
  assert.equal(lateRange.closed, false);

  const badFinality = evaluateUnsettledClosure({
    ...base,
    finalized_block_hash_matches: false,
  });
  assert.equal(badFinality.state, 'could_not_be_checked');
  assert.equal(badFinality.reason, 'finality_not_established');
});

test('solana recent blockhash uses the lastValidBlockHeight boundary', () => {
  const input = {
    close_method: 'solana_recent_blockhash',
    signed_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    read_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    range_complete: true,
    finalized_block_hash_matches: true,
    last_valid_block_height: '100',
    finalized_block_height: '100',
    blockhash_valid: true,
  };
  const open = evaluateUnsettledClosure(input);
  assert.equal(open.state, 'open');
  assert.equal(open.expiry_applies, true);
  assert.deepEqual(open.boundary, {
    field: 'lastValidBlockHeight',
    comparison: 'finalized_block_height > lastValidBlockHeight || !isBlockhashValid',
    value: '100',
  });
  const expired = evaluateUnsettledClosure({ ...input, finalized_block_height: '101' });
  assert.equal(expired.state, 'expired_unsettled');
  const invalidHash = evaluateUnsettledClosure({ ...input, blockhash_valid: false });
  assert.equal(invalidHash.state, 'expired_unsettled');
});

test('eip3009 cancel before expiry is cancelled; used state without evidence is unchecked', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-1-contrast-eip3009-still-open').input;
  const cancelled = evaluateUnsettledClosure({
    ...base,
    authorization_canceled_log: { timestamp: 1797338350 },
  });
  assert.equal(cancelled.state, 'cancelled');
  const used = evaluateUnsettledClosure({
    ...base,
    authorizationState: true,
  });
  assert.equal(used.state, 'could_not_be_checked');
  assert.equal(used.reason, 'eip3009_state_used_without_evidence');
});
