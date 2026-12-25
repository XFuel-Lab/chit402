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

function closedForState(state) {
  return state === 'settled' || state === 'expired_unsettled' || state === 'cancelled';
}

function expiryAppliesFor(closeMethod) {
  if (closeMethod === 'solana_durable_nonce') return false;
  if (
    closeMethod === 'eip3009'
    || closeMethod === 'permit2_signature_transfer'
    || closeMethod === 'solana_recent_blockhash'
  ) {
    return true;
  }
  return null;
}

function assertResultMeta(res, { expiry_applies, closed } = {}) {
  assert.equal(res.closed, closed ?? closedForState(res.state));
  if (expiry_applies !== undefined) assert.equal(res.expiry_applies, expiry_applies);
}

function evaluateChecked(input) {
  const res = evaluateUnsettledClosure(input);
  const method = input && typeof input === 'object' ? input.close_method : undefined;
  assertResultMeta(res, {
    expiry_applies: expiryAppliesFor(method),
    closed: closedForState(res.state),
  });
  if (method !== 'solana_durable_nonce') {
    assert.equal('nonce_account_value' in res, false);
  }
  return res;
}

function assertExpected(actual, expected, id) {
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(actual[key], value, `${id}: ${key}`);
  }
  assertResultMeta(actual, {
    closed: expected.closed,
    expiry_applies: expected.expiry_applies,
  });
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
    const actual = evaluateChecked(vector.input);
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
  assert.equal(validateClosureTransition(open, { closure_id: 'row-open-2', state: 'settled' }).ok, true);
  assert.equal(validateClosureTransition(open, { closure_id: 'row-open', state: 'settled' }).ok, false);
  const unchecked = { closure_id: 'row-unk', state: 'could_not_be_checked' };
  assert.equal(validateClosureTransition(unchecked, { closure_id: 'row-unk-2', state: 'expired_unsettled' }).ok, true);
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
  const lateRange = evaluateChecked({
    ...base,
    read_from_block: '22000010',
    earliest_required_block: '22000000',
  });
  assert.equal(lateRange.state, 'could_not_be_checked');
  assert.equal(lateRange.reason, 'range_starts_after_signing');
  assert.equal(lateRange.closed, false);

  const badFinality = evaluateChecked({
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
  const open = evaluateChecked(input);
  assert.equal(open.state, 'open');
  assert.equal(open.expiry_applies, true);
  assert.deepEqual(open.boundary, {
    field: 'lastValidBlockHeight',
    comparison: 'finalized_block_height > lastValidBlockHeight || !isBlockhashValid',
    value: '100',
  });
  const expired = evaluateChecked({ ...input, finalized_block_height: '101' });
  assert.equal(expired.state, 'expired_unsettled');
  const invalidHash = evaluateChecked({ ...input, blockhash_valid: false });
  assert.equal(invalidHash.state, 'expired_unsettled');
});

test('eip3009 cancel before expiry is cancelled; used state without evidence is unchecked', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-1-contrast-eip3009-still-open').input;
  const cancelled = evaluateChecked({
    ...base,
    authorization_canceled_log: { timestamp: 1797338350 },
  });
  assert.equal(cancelled.state, 'cancelled');
  const used = evaluateChecked({
    ...base,
    authorizationState: true,
  });
  assert.equal(used.state, 'could_not_be_checked');
  assert.equal(used.reason, 'eip3009_state_used_without_evidence');
});

test('malformed cancel logs do not close an open EIP-3009 row', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-1-contrast-eip3009-still-open').input;
  for (const bad of ['', 0, [], 'canceled']) {
    const actual = evaluateChecked({ ...base, authorization_canceled_log: bad });
    assert.equal(actual.state, 'open', String(bad));
  }
});

test('late EIP-3009 cancel after expiry stays expired_unsettled', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-1-eip3009-exact-boundary').input;
  const actual = evaluateChecked({
    ...base,
    authorizationState: true,
    authorization_canceled_log: { timestamp: 1797338354 },
  });
  assert.equal(actual.state, 'expired_unsettled');
  assert.equal(actual.reason, null);
});

test('unreadable range bounds fail closed', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-1-eip3009-exact-boundary').input;
  const actual = evaluateChecked({
    ...base,
    read_from_block: 'not-a-block',
    earliest_required_block: '22000000',
  });
  assert.equal(actual.state, 'could_not_be_checked');
  assert.equal(actual.reason, 'range_incomplete');
});

test('Permit2 unused nonce does not settle, and nonce must be a canonical string', () => {
  const base = FIXTURE.evaluations.find((v) => v.id === 'vector-2-permit2-exact-boundary').input;
  const unused = evaluateChecked({
    ...base,
    matching_transfer: { success: true },
  });
  assert.equal(unused.state, 'could_not_be_checked');
  assert.equal(unused.reason, 'permit2_contradictory_transfer_with_unset_bit');
  const numeric = evaluateChecked({
    ...base,
    authorization: { ...base.authorization, permit2_nonce: 7 },
  });
  assert.equal(numeric.state, 'could_not_be_checked');
  assert.equal(numeric.reason, 'invalid_permit2_nonce');
});

test('Permit2 invalidation must bind owner, word, and mask; incomplete consumption stays unchecked', () => {
  const matched = FIXTURE.evaluations.find((v) => v.id === 'vector-5-contrast-consuming-tx-matches').input;
  const unbound = evaluateChecked({
    ...matched,
    nonce_bit: 1,
    unordered_nonce_invalidation_log: {
      tx_hash: '0x6666666666666666666666666666666666666666666666666666666666666666',
      log_index: 2,
      owner: '0x9999999999999999999999999999999999999999',
      word_pos: '0',
      mask: '128',
    },
  });
  assert.equal(unbound.state, 'settled');

  const emptyTransfers = evaluateChecked({
    ...matched,
    consuming_tx: { tx_hash: matched.consuming_tx.tx_hash, transfers: [] },
  });
  assert.equal(emptyTransfers.state, 'could_not_be_checked');
  assert.equal(emptyTransfers.reason, 'permit2_consuming_tx_not_found');

  const failed = evaluateChecked({
    ...matched,
    consuming_tx: { ...matched.consuming_tx, success: false },
  });
  assert.equal(failed.state, 'could_not_be_checked');
  assert.equal(failed.reason, 'permit2_consuming_tx_not_found');
});

test('terminal correction requires a named prior closure_id', () => {
  const nameless = validateClosureTransition(
    { state: 'expired_unsettled' },
    { state: 'cancelled', reason: 'late_cancel' },
  );
  assert.equal(nameless.ok, false);
});

test('book projection strips payer aliases without mutating input', () => {
  const row = {
    authorization: {
      payer: '0x1111111111111111111111111111111111111111',
      from: '0x1111111111111111111111111111111111111111',
      recipient: '0x2222222222222222222222222222222222222222',
    },
    consuming_evidence: {
      kind: 'unordered_nonce_invalidation',
      owner: '0x1111111111111111111111111111111111111111',
    },
  };
  const projected = projectClosureRowForBook(row);
  assert.equal(row.authorization.from, '0x1111111111111111111111111111111111111111');
  assert.equal(projected.authorization.from, undefined);
  assert.equal(projected.authorization.payer, undefined);
  assert.equal(projected.consuming_evidence.owner, undefined);
  assert.equal(projected.authorization.recipient, row.authorization.recipient);
});

test('summarizeClosureRows joins attempt_id across a supersedes chain', () => {
  const summary = summarizeClosureRows([
    { closure_id: 'open-1', attempt_id: 'att-split', state: 'open' },
    { closure_id: 'paid-1', state: 'settled', supersedes: 'open-1', reason: 'transfer_finalized' },
  ]);
  assert.equal(summary.settled_after_open, 1);
  assert.equal(summary.open, 0);
});

function eipOpen() {
  return FIXTURE.evaluations.find((v) => v.id === 'vector-1-contrast-eip3009-still-open').input;
}
function eipExpired() {
  return FIXTURE.evaluations.find((v) => v.id === 'vector-1-eip3009-exact-boundary').input;
}
function permitOpen() {
  return FIXTURE.evaluations.find((v) => v.id === 'vector-2-permit2-exact-boundary').input;
}
function permitMatch() {
  return FIXTURE.evaluations.find((v) => v.id === 'vector-5-contrast-consuming-tx-matches').input;
}
function durableOpen() {
  return FIXTURE.evaluations.find((v) => v.id === 'vector-3-solana-durable-nonce-open').input;
}

test('MUST-FIX 1: unreadable EIP-3009 authorizationState does not expire', () => {
  const missing = evaluateChecked({ ...eipExpired(), authorizationState: undefined });
  assert.equal(missing.state, 'could_not_be_checked');
  assert.equal(missing.reason, 'authorization_state_unreadable');
  const nulled = evaluateChecked({ ...eipExpired(), authorizationState: null });
  assert.equal(nulled.state, 'could_not_be_checked');
  assert.equal(nulled.reason, 'authorization_state_unreadable');
});

test('MUST-FIX 2: explicit non-finalized finality fails closed even if hash matches', () => {
  const base = eipExpired();
  for (const patch of [
    { finality: false },
    { finality: 'confirmed' },
    { finality_established: false },
    { finalized: false },
  ]) {
    const actual = evaluateChecked({ ...base, finalized_block_hash_matches: true, ...patch });
    assert.equal(actual.state, 'could_not_be_checked', JSON.stringify(patch));
    assert.equal(actual.reason, 'finality_not_established');
  }
});

test('MUST-FIX 3: Permit2 unset nonce bit with matching_transfer is contradictory', () => {
  const actual = evaluateChecked({
    ...permitOpen(),
    matching_transfer: true,
  });
  assert.equal(actual.state, 'could_not_be_checked');
  assert.equal(actual.reason, 'permit2_contradictory_transfer_with_unset_bit');
  assert.equal(evaluateChecked(permitOpen()).state, 'open');
});

test('MUST-FIX 4: book projection strips identity fields deeply', () => {
  const row = {
    authorization: {
      payer: '0x1111111111111111111111111111111111111111',
      from: '0x1111111111111111111111111111111111111111',
      authorizer: '0x1111111111111111111111111111111111111111',
      recipient: '0x2222222222222222222222222222222222222222',
    },
    session: 'sess',
    session_id: 'sid',
    consuming_evidence: { kind: 'unordered_nonce_invalidation', owner: '0x1111111111111111111111111111111111111111' },
    nested: [{ from: '0x1111111111111111111111111111111111111111', keep: 1 }],
  };
  const projected = projectClosureRowForBook(row);
  assert.equal(projected.authorization.payer, undefined);
  assert.equal(projected.authorization.from, undefined);
  assert.equal(projected.authorization.authorizer, undefined);
  assert.equal(projected.session, undefined);
  assert.equal(projected.session_id, undefined);
  assert.equal(projected.consuming_evidence.owner, undefined);
  assert.equal(projected.nested[0].from, undefined);
  assert.equal(projected.nested[0].keep, 1);
  assert.equal(row.authorization.authorizer, '0x1111111111111111111111111111111111111111');
  assert.equal(projectClosureRowForBook(null), null);
});

test('MUST-FIX 5: transitions require distinct non-empty closure ids', () => {
  assert.equal(validateClosureTransition(null, { closure_id: 'a', state: 'open' }).ok, false);
  assert.equal(validateClosureTransition({ state: 'open' }, { closure_id: 'b', state: 'open' }).ok, false);
  assert.equal(validateClosureTransition(
    { closure_id: '', state: 'settled' },
    { closure_id: 'n', state: 'cancelled', supersedes: '', reason: 'x' },
  ).ok, false);
  assert.equal(validateClosureTransition(
    { closure_id: '  ', state: 'open' },
    { closure_id: 'n', state: 'open' },
  ).ok, false);
  assert.equal(validateClosureTransition(
    { closure_id: 't1', state: 'cancelled' },
    { closure_id: 't1', state: 'cancelled', supersedes: 't1', reason: 'x' },
  ).ok, false);
  assert.equal(validateClosureTransition(
    { closure_id: 'p', state: 'pending' },
    { closure_id: 'n', state: 'open' },
  ).ok, false);
});

test('Permit2 from_owner and amount boundaries', () => {
  const base = permitMatch();
  const transfer = { ...base.consuming_tx.transfers[0] };
  const withTransfer = (over) => evaluateChecked({
    ...base,
    consuming_tx: { tx_hash: base.consuming_tx.tx_hash, transfers: [{ ...transfer, ...over }] },
  });

  const fromMatch = withTransfer({
    from_owner: false,
    from: '0x1111111111111111111111111111111111111111',
  });
  assert.equal(fromMatch.state, 'settled');

  const fromCase = withTransfer({
    from_owner: false,
    from: '0x1111111111111111111111111111111111111111'.toUpperCase().replace('0X', '0x'),
  });
  assert.equal(fromCase.state, 'settled');

  const wrongFrom = withTransfer({
    from_owner: false,
    from: '0x9999999999999999999999999999999999999999',
  });
  assert.equal(wrongFrom.state, 'cancelled');
  assert.equal(wrongFrom.reason, 'permit2_nonce_consumed_by_other_transfer');

  const missingFrom = evaluateChecked({
    ...base,
    consuming_tx: {
      tx_hash: base.consuming_tx.tx_hash,
      transfers: [{
        token_contract: transfer.token_contract,
        to: transfer.to,
        value: transfer.value,
      }],
    },
  });
  assert.equal(missingFrom.state, 'could_not_be_checked');

  assert.equal(withTransfer({ value: '2000' }).state, 'settled');
  assert.equal(withTransfer({ value: '1999' }).state, 'cancelled');
  assert.equal(withTransfer({ value: '2001' }).state, 'settled');
  assert.equal(withTransfer({ value: '-1' }).state, 'could_not_be_checked');
  assert.equal(withTransfer({ value: 1.5 }).state, 'could_not_be_checked');
  assert.equal(withTransfer({ value: Number.MAX_SAFE_INTEGER + 1 }).state, 'could_not_be_checked');
});

test('domain guards cover missing and mismatched EVM/Solana fields', () => {
  const eip = eipExpired();
  assert.equal(evaluateChecked({
    ...eip,
    read_domain: { ...eip.read_domain, token_contract: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    signed_domain: { ...eip.signed_domain, token_contract: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { chain_id: 8453 },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { verifying_contract: eip.signed_domain.verifying_contract },
  }).reason, 'domain_mismatch');

  const sol = durableOpen();
  assert.equal(evaluateChecked({
    ...sol,
    signed_domain: { cluster: 'mainnet-beta' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    signed_domain: { program_id: sol.signed_domain.program_id },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    read_domain: { ...sol.read_domain, program_id: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
  }).reason, 'domain_mismatch');
});

test('validateClosureRow rejects remaining invalid combinations', () => {
  assert.equal(validateClosureRow(null).ok, false);
  const eip = {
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
  assert.equal(validateClosureRow({ ...eip, schema: 'other' }).ok, false);
  assert.equal(validateClosureRow({ ...eip, closure_id: '' }).ok, false);
  assert.equal(validateClosureRow({ ...eip, closed: true }).ok, false);
  assert.equal(validateClosureRow({ ...eip, closed: 'no' }).ok, false);
  assert.equal(validateClosureRow({ ...eip, expiry_applies: false }).ok, false);
  assert.equal(validateClosureRow({ ...eip, boundary: null }).ok, false);
  assert.equal(validateClosureRow({ ...eip, reason: 1 }).ok, false);
  assert.equal(validateClosureRow({ ...eip, supersedes: '' }).ok, false);
  assert.equal(validateClosureRow({ ...eip, supersedes: 'prev' }).ok, false);
  assert.equal(validateClosureRow({ ...eip, supersedes: 'prev', reason: 'fix' }).ok, true);
  assert.equal(validateClosureRow({ ...eip, receipt_ref: '' }).ok, false);
  assert.equal(validateClosureRow({ ...eip, receipt_ref: 12 }).ok, false);
  assert.equal(validateClosureRow({ ...eip, receipt_ref: 'base:0xabc' }).ok, true);

  const permit = {
    schema: SCHEMA_ID,
    closure_id: 'p2',
    close_method: 'permit2_signature_transfer',
    state: 'open',
    closed: false,
    expiry_applies: true,
    boundary: { field: 'deadline', comparison: 'finalized_block_timestamp > deadline', value: '1' },
    reason: null,
    nonce_bit: 0,
    domain: { token_contract: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    authorization: { permit2_nonce: '7' },
  };
  assert.equal(validateClosureRow(permit).ok, true);
  assert.equal(validateClosureRow({ ...permit, authorization: { permit2_nonce: '07' } }).ok, false);
  assert.equal(validateClosureRow({ ...permit, authorization: {} }).ok, false);
  assert.equal(validateClosureRow({ ...permit, domain: {} }).ok, false);
  assert.equal(validateClosureRow({
    ...permit,
    state: 'cancelled',
    closed: true,
    nonce_bit: 1,
  }).ok, false);

  const sol = {
    schema: SCHEMA_ID,
    closure_id: 's1',
    close_method: 'solana_durable_nonce',
    state: 'open',
    closed: false,
    expiry_applies: false,
    boundary: { field: 'nonce_account_value', comparison: 'nonce_account_value == signed_nonce', value: 'n' },
    reason: null,
    authorization: {},
  };
  assert.equal(validateClosureRow(sol).ok, true);
  assert.equal(validateClosureRow({ ...sol, authorization: { permit2_nonce: '1' } }).ok, false);
  assert.equal(validateClosureRow({
    ...sol,
    state: 'expired_unsettled',
    closed: true,
  }).ok, false);
});

test('guards, durable nonce unreadability, and remaining classifiers', () => {
  const durable = durableOpen();
  const blocked = evaluateChecked({ ...durable, range_complete: false });
  assert.equal(blocked.state, 'could_not_be_checked');
  assert.equal(blocked.expiry_applies, false);

  const late = evaluateChecked({
    ...eipExpired(),
    read_from_block: '22000010',
    earliest_required_block: '22000000',
  });
  assert.equal(late.reason, 'range_starts_after_signing');

  const hash = evaluateChecked({ ...eipExpired(), finalized_block_hash_matches: false });
  assert.equal(hash.reason, 'finality_not_established');

  const unread = evaluateChecked({
    ...durable,
    nonce_account_value_at_finalized: '',
  });
  assert.equal(unread.state, 'could_not_be_checked');
  assert.equal(unread.reason, 'durable_nonce_unreadable');

  assert.equal(evaluateChecked({ close_method: 'nope' }).reason, 'unknown_close_method');
  assert.equal(evaluateChecked({
    ...eipOpen(),
    authorization: { ...eipOpen().authorization, permit2_nonce: '1' },
  }).reason, 'eip3009_must_not_have_permit2_nonce');
  assert.equal(evaluateChecked({
    ...eipOpen(),
    authorization: { ...eipOpen().authorization, auth_nonce: '0xzz' },
  }).reason, 'invalid_auth_nonce');
  assert.equal(evaluateChecked({
    ...eipOpen(),
    finalized_block_timestamp: 'nope',
  }).reason, 'missing_expiry_fields');
  assert.equal(evaluateChecked({
    ...eipOpen(),
    matching_transfer: { success: false },
  }).state, 'open');
  assert.equal(evaluateChecked({
    ...eipOpen(),
    matching_transfer: true,
  }).state, 'settled');

  const recent = {
    close_method: 'solana_recent_blockhash',
    signed_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    read_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    range_complete: true,
    finalized_block_hash_matches: true,
    last_valid_block_height: '100',
    finalized_block_height: '100',
    blockhash_valid: true,
  };
  assert.equal(evaluateChecked({ ...recent, matching_transfer: true }).state, 'settled');
  assert.equal(evaluateChecked({ ...recent, auth_nonce: '0x11' }).reason, 'solana_must_not_have_evm_nonce');
  assert.equal(evaluateChecked({ ...recent, last_valid_block_height: undefined }).reason, 'missing_last_valid_block_height');
  assert.equal(evaluateChecked({
    ...recent,
    blockhash_valid: undefined,
    finalized_block_height: undefined,
  }).reason, 'blockhash_status_unreadable');

  assert.equal(evaluateChecked({
    ...permitOpen(),
    authorization: { ...permitOpen().authorization, auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111' },
  }).reason, 'permit2_must_not_have_auth_nonce');
  assert.equal(evaluateChecked({ ...permitOpen(), nonce_bit: 2 }).reason, 'nonce_bit_unreadable');
  assert.equal(evaluateChecked({
    ...permitOpen(),
    signed_domain: { ...permitOpen().signed_domain, token_contract: 'bad' },
    read_domain: { ...permitOpen().read_domain, token_contract: 'bad' },
  }).state, 'could_not_be_checked');

  assert.equal(evaluateChecked({
    ...durable,
    authorization: { permit2_nonce: '1' },
  }).reason, 'solana_must_not_have_evm_nonce');
  assert.equal(evaluateChecked({
    ...durable,
    nonce_account_value: durable.signed_nonce,
    nonce_account_value_at_finalized: undefined,
  }).state, 'open');
});

test('SF-1 rejects unbound or malformed Permit2 invalidation logs', () => {
  const base = {
    ...permitMatch(),
    consuming_tx: null,
    unordered_nonce_invalidation_log: {
      tx_hash: '0x6666666666666666666666666666666666666666666666666666666666666666',
      log_index: 2,
      owner: '0x1111111111111111111111111111111111111111',
      word_pos: '0',
      mask: '128',
    },
  };
  assert.equal(evaluateChecked(base).state, 'cancelled');
  assert.equal(evaluateChecked({
    ...base,
    unordered_nonce_invalidation_log: { ...base.unordered_nonce_invalidation_log, tx_hash: '0xABC' },
  }).reason, 'permit2_consuming_tx_not_found');
  assert.equal(evaluateChecked({
    ...base,
    unordered_nonce_invalidation_log: { ...base.unordered_nonce_invalidation_log, log_index: -1 },
  }).reason, 'permit2_consuming_tx_not_found');
  assert.equal(evaluateChecked({
    ...base,
    unordered_nonce_invalidation_log: { ...base.unordered_nonce_invalidation_log, owner: '0x9999999999999999999999999999999999999999' },
  }).reason, 'permit2_consuming_tx_not_found');
  assert.equal(evaluateChecked({
    ...base,
    unordered_nonce_invalidation_log: { ...base.unordered_nonce_invalidation_log, word_pos: '1' },
  }).reason, 'permit2_consuming_tx_not_found');
  assert.equal(evaluateChecked({
    ...base,
    unordered_nonce_invalidation_log: { ...base.unordered_nonce_invalidation_log, mask: '0' },
  }).reason, 'permit2_consuming_tx_not_found');
  assert.equal(evaluateChecked({
    ...base,
    unordered_nonce_invalidation_log: { ...base.unordered_nonce_invalidation_log, mask: '1' },
  }).reason, 'permit2_consuming_tx_not_found');
});

test('SF-2 rejects negative and unsafe integers in expiry and range fields', () => {
  assert.equal(evaluateChecked({
    ...eipExpired(),
    finalized_block_timestamp: -1,
  }).reason, 'missing_expiry_fields');
  assert.equal(evaluateChecked({
    ...eipExpired(),
    finalized_block_timestamp: Number.MAX_SAFE_INTEGER + 1,
  }).reason, 'missing_expiry_fields');
  assert.equal(evaluateChecked({
    ...eipExpired(),
    read_from_block: -5,
    earliest_required_block: '22000000',
  }).reason, 'range_incomplete');
});

test('SF-3 and NIT-1: summarize dedupes attempt_ref re-checks and survives cycles', () => {
  const rechecks = summarizeClosureRows([
    { closure_id: 'r1', attempt_ref: 'att-r', state: 'open' },
    { closure_id: 'r2', attempt_ref: 'att-r', state: 'could_not_be_checked' },
    { closure_id: 'r3', attempt_ref: 'att-r', state: 'open' },
  ]);
  assert.equal(rechecks.open, 1);
  assert.equal(rechecks.could_not_be_checked, 0);

  const cycle = summarizeClosureRows([
    { closure_id: 'c-a', state: 'open', supersedes: 'c-b' },
    { closure_id: 'c-b', state: 'cancelled', supersedes: 'c-a', reason: 'cycle' },
  ]);
  assert.equal(cycle.open + cycle.cancelled, 1);

  const empty = summarizeClosureRows(null);
  assert.deepEqual(empty, {
    open: 0,
    expired_unsettled: 0,
    cancelled: 0,
    could_not_be_checked: 0,
    settled_after_open: 0,
  });
  const skipped = summarizeClosureRows([null, 'x', { state: 'open' }]);
  assert.equal(skipped.open, 1);
});

test('NIT-2: cancel before expiry cancels; cancel at/after expiry stays expired', () => {
  const before = evaluateChecked({
    ...eipOpen(),
    authorizationState: true,
    authorization_canceled_log: { timestamp: 1797338350 },
  });
  assert.equal(before.state, 'cancelled');

  const atExpiry = evaluateChecked({
    ...eipExpired(),
    authorizationState: false,
    authorization_canceled_log: { timestamp: 1797338354 },
  });
  assert.equal(atExpiry.state, 'expired_unsettled');

  const after = evaluateChecked({
    ...eipExpired(),
    authorizationState: true,
    authorization_canceled_log: { timestamp: 1797338400 },
  });
  assert.equal(after.state, 'expired_unsettled');
});

test('enabled flag rejects non-string truthy values after trim rules', () => {
  assert.equal(unsettledClosureEnabled(null), false);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: true }), true);
  assert.equal(unsettledClosureEnabled({ CHIT_UNSETTLED_CLOSURE_ENABLED: 'TRUE' }), false);
});

test('domain fallback and missing or malformed EVM/Solana bindings fail closed', () => {
  const eip = eipExpired();
  const { signed_domain: signed, read_domain: read, ...eipRest } = eip;
  const viaDomain = evaluateChecked({ ...eipRest, domain: signed, read_domain: read });
  assert.equal(viaDomain.state, 'expired_unsettled');

  assert.equal(evaluateChecked({ ...eip, signed_domain: undefined }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({ ...eip, read_domain: undefined }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { ...signed, verifying_contract: 'not-an-address' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    read_domain: { ...read, verifying_contract: '0x1234' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { verifying_contract: signed.verifying_contract },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    read_domain: { verifying_contract: read.verifying_contract },
  }).reason, 'domain_mismatch');

  const token = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { ...signed, token_contract: token },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    read_domain: { ...read, token_contract: token },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { ...signed, token_contract: 'bad-token' },
    read_domain: { ...read, token_contract: 'bad-token' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...eip,
    signed_domain: { ...signed, token_contract: token },
    read_domain: { ...read, token_contract: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
  }).reason, 'domain_mismatch');
  const bothTokens = evaluateChecked({
    ...eip,
    signed_domain: { ...signed, token_contract: token },
    read_domain: { ...read, token_contract: token },
  });
  assert.equal(bothTokens.state, 'expired_unsettled');

  const permit = permitOpen();
  assert.equal(evaluateChecked({
    ...permit,
    read_domain: {
      ...permit.read_domain,
      token_contract: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    },
  }).reason, 'domain_mismatch');

  const sol = durableOpen();
  assert.equal(evaluateChecked({ ...sol, read_domain: undefined }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    signed_domain: { ...sol.signed_domain, program_id: '' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    read_domain: { ...sol.read_domain, program_id: '' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    signed_domain: { cluster: sol.signed_domain.cluster },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    read_domain: { cluster: sol.read_domain.cluster },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    signed_domain: { ...sol.signed_domain, cluster: '' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    read_domain: { ...sol.read_domain, cluster: '' },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    signed_domain: { program_id: sol.signed_domain.program_id },
  }).reason, 'domain_mismatch');
  assert.equal(evaluateChecked({
    ...sol,
    read_domain: { program_id: sol.read_domain.program_id },
  }).reason, 'domain_mismatch');
});

test('range completeness and alternate finality flags are enforced', () => {
  const base = eipExpired();
  const onlyFrom = evaluateChecked({
    ...base,
    earliest_required_block: undefined,
    read_from_block: '22000000',
  });
  assert.equal(onlyFrom.state, 'expired_unsettled');

  assert.equal(evaluateChecked({
    ...base,
    earliest_required_block: undefined,
    read_from_block: 'bad',
  }).reason, 'range_incomplete');
  assert.equal(evaluateChecked({
    ...base,
    read_from_block: undefined,
    earliest_required_block: 'bad',
  }).reason, 'range_incomplete');
  const onlyEarliest = evaluateChecked({
    ...base,
    read_from_block: undefined,
    earliest_required_block: '22000000',
  });
  assert.equal(onlyEarliest.state, 'expired_unsettled');

  const { finalized_block_hash_matches: _hash, ...noHash } = base;
  assert.equal(evaluateChecked({ ...noHash, finality: true }).state, 'expired_unsettled');
  assert.equal(evaluateChecked({ ...noHash, finality: 'finalized' }).state, 'expired_unsettled');
  assert.equal(evaluateChecked({ ...noHash, finality_established: true }).state, 'expired_unsettled');
  assert.equal(evaluateChecked({
    ...base,
    finalized_block_hash_matches: false,
    finality: true,
  }).reason, 'finality_not_established');
});

test('Permit2 transfer completeness, invalidation index 0, and consuming tx failures', () => {
  const matched = permitMatch();
  const transfer = { ...matched.consuming_tx.transfers[0] };

  assert.equal(evaluateChecked({
    ...matched,
    matching_transfer: 'yes',
    consuming_tx: { tx_hash: matched.consuming_tx.tx_hash, transfers: ['not-an-object'] },
  }).reason, 'permit2_consuming_tx_not_found');

  assert.equal(evaluateChecked({
    ...matched,
    authorization: { ...matched.authorization, payer: undefined },
    consuming_tx: {
      tx_hash: matched.consuming_tx.tx_hash,
      transfers: [{ ...transfer, from_owner: false, from: transfer.from }],
    },
  }).reason, 'permit2_consuming_tx_not_found');

  assert.equal(evaluateChecked({
    ...matched,
    authorization: { ...matched.authorization, payer: undefined },
    consuming_tx: {
      tx_hash: matched.consuming_tx.tx_hash,
      transfers: [{
        token_contract: transfer.token_contract,
        from: transfer.from,
        to: transfer.to,
        value: transfer.value,
      }],
    },
  }).reason, 'permit2_consuming_tx_not_found');

  const invalidation = {
    ...matched,
    consuming_tx: null,
    unordered_nonce_invalidation_log: {
      tx_hash: '0x6666666666666666666666666666666666666666666666666666666666666666',
      log_index: 0,
      owner: '0x1111111111111111111111111111111111111111',
      word_pos: '0',
      mask: '128',
    },
  };
  const accepted = evaluateChecked(invalidation);
  assert.equal(accepted.state, 'cancelled');
  assert.equal(accepted.reason, 'permit2_nonce_invalidated');
  assert.equal(accepted.consuming_evidence.log_index, 0);

  const { word_pos: _word, ...noWord } = invalidation.unordered_nonce_invalidation_log;
  assert.equal(evaluateChecked({
    ...invalidation,
    unordered_nonce_invalidation_log: noWord,
  }).reason, 'permit2_consuming_tx_not_found');
  const { mask: _mask, ...noMask } = invalidation.unordered_nonce_invalidation_log;
  assert.equal(evaluateChecked({
    ...invalidation,
    unordered_nonce_invalidation_log: noMask,
  }).reason, 'permit2_consuming_tx_not_found');

  for (const patch of [
    { reverted: true },
    { status: 0 },
    { status: '0' },
    { status: '0x0' },
    { status: false },
  ]) {
    const failed = evaluateChecked({
      ...matched,
      consuming_tx: { ...matched.consuming_tx, ...patch },
    });
    assert.equal(failed.state, 'could_not_be_checked', JSON.stringify(patch));
    assert.equal(failed.reason, 'permit2_consuming_tx_not_found');
  }
  assert.equal(evaluateChecked({
    ...matched,
    consuming_tx: { ...matched.consuming_tx, tx_hash: '' },
  }).reason, 'permit2_consuming_tx_not_found');
});

test('boundary integers, cancel flags, schema gaps, and summary tips', () => {
  const zeroTs = evaluateChecked({
    ...eipOpen(),
    finalized_block_timestamp: 0n,
    authorization: { ...eipOpen().authorization, valid_before: 1n },
  });
  assert.equal(zeroTs.state, 'open');

  const zeroHeight = evaluateChecked({
    close_method: 'solana_recent_blockhash',
    signed_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    read_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    range_complete: true,
    finalized_block_hash_matches: true,
    last_valid_block_height: 0n,
    finalized_block_height: 0n,
    blockhash_valid: true,
  });
  assert.equal(zeroHeight.state, 'open');

  assert.equal(evaluateChecked({
    ...permitOpen(),
    authorization: { ...permitOpen().authorization, permit2_nonce: '0' },
  }).state, 'open');
  assert.equal(evaluateChecked({
    ...permitOpen(),
    authorization: {
      ...permitOpen().authorization,
      permit2_nonce: ((1n << 256n) - 1n).toString(),
    },
  }).state, 'open');

  assert.equal(evaluateChecked({
    ...eipOpen(),
    matching_transfer: { matched: false },
  }).state, 'open');

  const cancelOpen = evaluateChecked({
    ...eipOpen(),
    authorization_canceled_log: true,
  });
  assert.equal(cancelOpen.state, 'cancelled');
  const cancelExpired = evaluateChecked({
    ...eipExpired(),
    authorizationState: false,
    authorization_canceled_log: true,
  });
  assert.equal(cancelExpired.state, 'expired_unsettled');

  const missingHeight = evaluateChecked({
    close_method: 'solana_recent_blockhash',
    signed_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    read_domain: { program_id: '11111111111111111111111111111111', cluster: 'mainnet-beta' },
    range_complete: true,
    finalized_block_hash_matches: true,
    last_valid_block_height: '100',
    blockhash_valid: true,
  });
  assert.equal(missingHeight.state, 'could_not_be_checked');
  assert.equal(missingHeight.reason, 'blockhash_status_unreadable');

  const flatAuth = evaluateChecked({
    close_method: 'eip3009',
    signed_domain: eipExpired().signed_domain,
    read_domain: eipExpired().read_domain,
    range_complete: true,
    finalized_block_hash_matches: true,
    finalized_block_timestamp: 1797338354,
    authorizationState: false,
    auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111',
    valid_before: '1797338354',
  });
  assert.equal(flatAuth.state, 'expired_unsettled');

  const row = {
    schema: SCHEMA_ID,
    closure_id: 'meta-1',
    close_method: 'eip3009',
    state: 'open',
    closed: false,
    expiry_applies: true,
    boundary: { field: 'validBefore', comparison: 'finalized_block_timestamp >= validBefore', value: '1' },
    reason: null,
    authorization: { auth_nonce: '0x1111111111111111111111111111111111111111111111111111111111111111' },
  };
  assert.equal(validateClosureRow({
    ...row,
    boundary: { field: 'validBefore', value: '1' },
  }).ok, false);
  assert.equal(validateClosureRow({
    ...row,
    boundary: { field: 'validBefore', comparison: 'finalized_block_timestamp >= validBefore' },
  }).ok, false);

  const permitRow = {
    schema: SCHEMA_ID,
    closure_id: 'p2-settled',
    close_method: 'permit2_signature_transfer',
    state: 'settled',
    closed: true,
    expiry_applies: true,
    boundary: { field: 'deadline', comparison: 'finalized_block_timestamp > deadline', value: '1' },
    reason: null,
    nonce_bit: 0,
    domain: { token_contract: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    authorization: { permit2_nonce: '7' },
  };
  assert.equal(validateClosureRow(permitRow).ok, true);
  assert.equal(validateClosureRow({
    ...permitRow,
    nonce_bit: 1,
    consuming_evidence: { kind: 123 },
  }).ok, false);

  assert.equal(validateClosureTransition(
    { closure_id: 'prev', state: 'open' },
    { state: 'settled' },
  ).ok, false);
  assert.equal(validateClosureTransition(
    { closure_id: 'prev', state: 'open' },
    { closure_id: '', state: 'settled' },
  ).ok, false);
  assert.equal(validateClosureTransition(
    { closure_id: 'prev', state: 'expired_unsettled' },
    { closure_id: '   ', state: 'cancelled', supersedes: 'prev', reason: 'fix' },
  ).ok, false);

  const expiredTip = summarizeClosureRows([
    { closure_id: 'exp-1', state: 'expired_unsettled' },
  ]);
  assert.equal(expiredTip.expired_unsettled, 1);
  assert.equal(expiredTip.open, 0);

  const byAttemptId = summarizeClosureRows([
    { closure_id: 'a1', attempt_id: 'att-group', state: 'open' },
    { closure_id: 'a2', attempt_id: 'att-group', state: 'could_not_be_checked' },
  ]);
  assert.equal(byAttemptId.open, 0);
  assert.equal(byAttemptId.could_not_be_checked, 1);
});

test('undated EIP-3009 cancel after expiry stays unchecked when the nonce is used', () => {
  const undated = evaluateChecked({
    ...eipExpired(),
    authorizationState: true,
    authorization_canceled_log: true,
  });
  assert.equal(undated.state, 'could_not_be_checked');
  assert.equal(undated.reason, 'authorization_canceled_timestamp_unreadable');
  assert.equal(undated.closed, false);

  const unused = evaluateChecked({
    ...eipExpired(),
    authorizationState: false,
    authorization_canceled_log: { note: 'undated' },
  });
  assert.equal(unused.state, 'expired_unsettled');
});

test('Permit2 consumed nonce stays unchecked when match fields are unreadable', () => {
  const base = permitMatch();
  const missingRecipient = evaluateChecked({
    ...base,
    authorization: {
      permit2_nonce: base.authorization.permit2_nonce,
      payer: base.authorization.payer,
      amount_atomic: base.authorization.amount_atomic,
      deadline: base.authorization.deadline,
    },
  });
  assert.equal(missingRecipient.state, 'could_not_be_checked');
  assert.equal(missingRecipient.reason, 'permit2_consuming_tx_not_found');

  const missingAmount = evaluateChecked({
    ...base,
    authorization: {
      permit2_nonce: base.authorization.permit2_nonce,
      payer: base.authorization.payer,
      expected_recipient: base.authorization.expected_recipient,
      deadline: base.authorization.deadline,
    },
  });
  assert.equal(missingAmount.state, 'could_not_be_checked');
  assert.equal(missingAmount.reason, 'permit2_consuming_tx_not_found');
});

test('summarizeClosureRows keeps anonymous rows separate and joins names found later', () => {
  const anonymous = summarizeClosureRows([
    { state: 'open' },
    { state: 'settled' },
  ]);
  assert.equal(anonymous.open, 1);
  assert.equal(anonymous.settled_after_open, 0);

  const namedLater = summarizeClosureRows([
    { closure_id: 'early-open', state: 'open' },
    {
      closure_id: 'later-paid',
      attempt_id: 'att-later',
      state: 'settled',
      supersedes: 'early-open',
      reason: 'transfer_finalized',
    },
  ]);
  assert.equal(namedLater.open, 0);
  assert.equal(namedLater.settled_after_open, 1);
});

test('summarizeClosureRows folds object attempt_ref advances', () => {
  const summary = summarizeClosureRows([
    {
      closure_id: 'obj-open',
      attempt_ref: { kind: 'x402_pending', pending_id: 'pend-1' },
      state: 'open',
    },
    {
      closure_id: 'obj-paid',
      attempt_ref: { pending_id: 'pend-1', kind: 'x402_pending' },
      state: 'settled',
    },
    {
      closure_id: 'obj-other',
      attempt_ref: { kind: 'x402_pending', pending_id: 'pend-2' },
      state: 'open',
    },
  ]);
  assert.equal(summary.open, 1);
  assert.equal(summary.settled_after_open, 1);
});
