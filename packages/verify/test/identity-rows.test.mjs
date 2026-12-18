/**
 * Identity rows on chit receipts. Offline unit and CLI checks.
 * A receipt that is not given rows keeps the verdict it had before.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { receiptLeafHash } from '../dist/eip712.js';
import { evaluateIdentity, identityTrustHistory } from '../dist/identity-rows.js';
import { ISSUER_JWS_TYP, verifyIssuerJws } from '../dist/index.js';
import { loadBundledIssuerHistory } from '../dist/issuer-history.js';
import { jcsCanonicalize } from '../dist/jcs.js';
import { publicReceiptPayload } from '../dist/public-attestation.js';
import { attachIdentityVerdict, buildVerifyVerdict, humanVerdictLines } from '../dist/verdict.js';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));
const holderFixture = fileURLToPath(new URL('./fixtures/public/chit-1ebc5616.json', import.meta.url));
const v10Fixture = fileURLToPath(new URL('./fixtures/slot-typing/v10-synthetic.json', import.meta.url));
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PAYER = '0x253695Ff2DAa549980D9181B962d042B73A5e499';
const TASK = 'xfuel-00000000-0000-4000-8000-0000000000aa';
const ROW = 'ab'.repeat(32);
const REF = `base:0x${'ab'.repeat(32)}`;
const IAT = Math.floor(Date.parse('2024-06-01T00:00:00Z') / 1000);

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function signBytes(bytes, typ, key) {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ, kid: key.kid }));
  const input = `${header.toString('base64url')}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function historyEntry(key, patch = {}) {
  return {
    kid: key.kid,
    jwk: key.publicJwk,
    alg: 'ES256',
    not_before: '2020-01-01T00:00:00Z',
    not_after: null,
    status: 'active',
    revoked_at: null,
    ...patch,
  };
}

function holder({ key, taskId = TASK, rowHash = ROW, payer = PAYER, asset = USDC, ref = REF, iat = IAT, extra = {} }) {
  const claims = {
    task_id: taskId,
    payload_version: 7,
    iat,
    payment: { rail: 'usdc', ref, asset, gross_amount: '2000' },
    caller_binding: { payer_wallet: payer },
  };
  const book = { schema: 'chit402.book_seq.v1', task_id: taskId, row_hash: rowHash };
  return {
    task_id: taskId,
    row_hash: rowHash,
    payment: claims.payment,
    caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signBytes(JSON.stringify(claims), 'chit402-receipt+jwt', key),
    },
    book_chain: {
      row_hash: rowHash,
      issuer_signature: {
        alg: 'ES256',
        kid: key.kid,
        jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt', key),
      },
    },
    inclusion: { leaf: receiptLeafHash(taskId, rowHash) },
    ...extra,
  };
}

function observedPosition() {
  return {
    form: 'observed_offchain',
    observer_id: 'did:web:example.test',
    observed_at: '2024-06-01T00:00:00Z',
    statement_hash: 'cd'.repeat(32),
  };
}

function evmPosition(block, tx, log, hash = `0x${'11'.repeat(32)}`) {
  return {
    form: 'evm_event',
    chain_id: 'eip155:8453',
    block_number: block,
    block_hash: hash,
    tx_index: tx,
    log_index: log,
    tx_hash: `0x${'22'.repeat(32)}`,
  };
}

function rowBody(leaf, patch = {}) {
  return {
    schema: 'x402.identity_row.v1',
    row_version: 1,
    row_id: '0123456789abcdef0123456789abcdef',
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    receipt_hash: leaf,
    payment_key: {
      chain_id: 'eip155:8453',
      tx_ref: `0x${'ab'.repeat(32)}`,
      asset: USDC.toLowerCase(),
      payer: PAYER.toLowerCase(),
      auth_nonce: null,
    },
    source: { kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}`, impl: null },
    subject: {
      kind: 'wallet',
      id: PAYER.toLowerCase(),
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: PAYER.toLowerCase() },
    },
    read_position: observedPosition(),
    verdict: 'holds',
    reason: null,
    freshness: { reference: 'settlement_position', max_lag_blocks: null, max_lag_slots: null, max_age_seconds: null },
    policy_hash: 'ee'.repeat(32),
    evidence: { class: 'issuer_observed', digest: 'ff'.repeat(32), raw_ref: null },
    supersedes_row_id: null,
    ...patch,
  };
}

function sealRow(body, key, payloadBytes) {
  const canonical = jcsCanonicalize(body);
  const row_hash = sha256(canonical);
  const jws = signBytes(payloadBytes || canonical, 'chit402-identity-row+jwt', key);
  return { ...body, row_hash, signature: { alg: 'ES256', kid: key.kid, jws } };
}

function policyBody(patch = {}) {
  return {
    schema: 'chit402.identity_policy.v1',
    policy_version: 1,
    canon: 'chit402-jcs-v1',
    issued_at: '2024-06-01T00:00:00Z',
    effective_position: {
      form: 'evm_state',
      chain_id: 'eip155:8453',
      block_number: 1,
      block_hash: `0x${'33'.repeat(32)}`,
    },
    combination_rule: 'all_required',
    reject_unknown_rows: true,
    require_chain_recompute: false,
    trusted_row_kids: [],
    required_sources: [{ kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}`, max_lag_blocks: 5 }],
    optional_sources: [],
    ...patch,
  };
}

function sealPolicy(body, key, { signIt = false, alg = 'ES256' } = {}) {
  const canonical = jcsCanonicalize(body);
  const policy_hash = sha256(canonical);
  let principal_signature = null;
  if (signIt) {
    principal_signature = {
      alg,
      kid: key.kid,
      jws: alg === 'ES256' ? signBytes(canonical, 'chit402-identity-policy+jwt', key) : 'a.b.c',
    };
  }
  return { ...body, policy_hash, principal_signature };
}

function scene(patch = {}) {
  const key = syntheticIssuerKey(`identity-rows ${patch.seed || 'primary'}`);
  const history = { entries: [historyEntry(key, patch.entry || {})] };
  const receipt = holder({ key, ...(patch.receipt || {}) });
  const leaf = receiptLeafHash(TASK, ROW);
  const unsigned = policyBody({ trusted_row_kids: [key.kid], ...(patch.policy || {}) });
  const policy = sealPolicy(unsigned, key, patch.policySign || {});
  const row = sealRow(rowBody(leaf, { policy_hash: policy.policy_hash, ...(patch.row || {}) }), key);
  return { key, history, receipt, leaf, row, policy };
}

function run(input) {
  return evaluateIdentity(input);
}

function runCli(args, { traceNet = false } = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  let trace = null;
  const nodeArgs = [cli, ...args];
  if (traceNet) {
    const dir = mkdtempSync(path.join(tmpdir(), 'chit402-id-'));
    trace = path.join(dir, 'trace.jsonl');
    writeFileSync(trace, '');
    env.CHIT402_NET_TRACE = trace;
    delete env.CHIT402_STUB_HISTORY;
    nodeArgs.unshift('--import', pathToFileURL(harness).href);
  }
  const result = spawnSync(process.execPath, nodeArgs, { encoding: 'utf8', env, timeout: 30000 });
  const calls = trace ? readFileSync(trace, 'utf8').split('\n').filter(Boolean) : [];
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '', calls };
}

function writeTemp(name, value) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-id-'));
  const file = path.join(dir, name);
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

test('T1 legacy receipts without identity flags keep a 0, 1, or 2 exit and omit identity', () => {
  const plain = runCli([holderFixture, '--offline', '--json']);
  assert.ok(plain.status === 0 || plain.status === 1 || plain.status === 2, plain.stdout + plain.stderr);
  const body = JSON.parse(plain.stdout);
  assert.equal(body.identity, undefined);
  assert.equal(body.exit_code, plain.status);
  const human = runCli([holderFixture, '--offline']);
  const first = human.stdout.trim().split('\n')[0];
  assert.match(first, /^(VERIFIED|INVALID|COULD_NOT_CHECK|NOT_IN_LOG|PENDING|VERIFIED_PUBLIC|PAYMENT PROVEN)$/);
  assert.equal(human.status, plain.status);

  const rows = writeTemp('rows.json', []);
  const { policy } = scene();
  const policyFile = writeTemp('policy.json', policy);
  const enforced = runCli([holderFixture, '--offline', '--json', '--identity-policy', policyFile, '--identity-rows', rows]);
  const enforcedBody = JSON.parse(enforced.stdout);
  if (plain.status === 1) assert.equal(enforced.status, 1);
  else {
    assert.equal(enforced.status, 2, enforced.stdout);
    assert.equal(enforcedBody.identity.reason, 'missing_required_source');
    assert.equal(enforcedBody.identity.result, 'unverified');
  }
});

test('T2 a sibling identity_rows field is ignored unless the caller opts in', () => {
  const original = JSON.parse(readFileSync(holderFixture, 'utf8'));
  const withSibling = writeTemp('sibling.json', { ...original, identity_rows: [{ schema: 'not-a-row' }] });
  const left = runCli([holderFixture, '--offline']);
  const right = runCli([withSibling, '--offline']);
  assert.equal(right.status, left.status);
  assert.equal(right.stdout.trim().split('\n')[0], left.stdout.trim().split('\n')[0]);
  const unknown = runCli([holderFixture, '--offline', '--not-a-real-flag']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stdout + unknown.stderr, /removed_flag|not a verifier flag/);
});

test('T3 holder join uses the signed book row, and an edited outer row hash exits 1', () => {
  const bundled = loadBundledIssuerHistory().document;
  const key = syntheticIssuerKey('identity-rows fixture join');
  const history = identityTrustHistory(bundled, { entries: [historyEntry(key)] });
  const receipt = JSON.parse(readFileSync(holderFixture, 'utf8'));
  const leaf = receiptLeafHash(receipt.task_id, receipt.book_chain.row_hash);
  const again = receiptLeafHash(receipt.task_id, receipt.book_chain.row_hash);
  assert.equal(again, leaf);
  const payer = '0x253695ff2daa549980d9181b962d042b73a5e499';
  const row = sealRow(rowBody(leaf, {
    payment_key: {
      chain_id: 'eip155:8453',
      tx_ref: '0xf63ed6a83106d84a04b18a53ebbd73ff4c1fce280ec1a6035c5bdc2bed283f6f',
      asset: USDC.toLowerCase(),
      payer,
      auth_nonce: null,
    },
    subject: {
      kind: 'wallet',
      id: payer,
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: payer },
    },
  }), key);
  const joined = run({
    rows: [row],
    receipt: { ...receipt, payload_hash: 'ff'.repeat(32) },
    history,
    offline: true,
  });
  assert.equal(joined.exit_code, 0, JSON.stringify(joined));
  assert.equal(joined.receipt_join, 'recomputed');
  assert.equal(joined.assurance, 'issuer_observed');

  const edited = run({
    rows: [row],
    receipt: { ...receipt, row_hash: '00'.repeat(32) },
    history,
    offline: true,
  });
  assert.equal(edited.exit_code, 1);
  assert.equal(edited.reason, 'identity_row_binding_mismatch');

  const v10 = JSON.parse(readFileSync(v10Fixture, 'utf8'));
  const v10doc = v10.receipt && v10.receipt.issuer_signature ? v10.receipt : v10;
  const stripped = { ...v10doc, book_chain: { ...v10doc.book_chain } };
  delete stripped.issuer_signature;
  delete stripped.book_chain.issuer_signature;
  const unavailable = run({ rows: [row], receipt: stripped, history, offline: true });
  assert.equal(unavailable.exit_code, 0);
  assert.equal(unavailable.result, 'not_checked');
  assert.equal(unavailable.reason, 'receipt_hash_unavailable');
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const enforced = run({ rows: [row], policy, receipt: stripped, history, offline: true });
  assert.equal(enforced.exit_code, 2);
  assert.equal(enforced.reason, 'receipt_hash_unavailable');
});

test('T4 a public shell joins through an attestation or a verified inclusion proof', () => {
  const { key, history, leaf } = scene();
  const claims = {
    attested_at: '2024-06-01T00:01:00.000Z',
    iss: 'chit402',
    issued_at: '2024-06-01T00:00:00.000Z',
    log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
    payment: {
      asset: USDC.toLowerCase(),
      gross_amount: '2000',
      payee: `0x${'22'.repeat(20)}`,
      rail: 'usdc',
      ref: REF,
      settled_amount: '2000',
    },
    task_id: TASK,
  };
  const jws = signBytes(publicReceiptPayload(claims), 'chit402-public-receipt+jwt', key);
  const shell = {
    schema: 'chit402.receipt_shell.v1',
    task_id: TASK,
    public_attestation: { jws },
    inclusion: { leaf_hash: leaf },
  };
  const row = sealRow(rowBody(leaf), key);
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const joined = run({ rows: [row], policy, receipt: shell, history, offline: true });
  assert.equal(joined.receipt_join, 'recomputed', JSON.stringify(joined));
  assert.notEqual(joined.reason, 'receipt_hash_unavailable');

  const disagree = run({
    rows: [row],
    policy,
    receipt: { ...shell, inclusion: { leaf_hash: '00'.repeat(32) } },
    history,
    offline: true,
  });
  assert.equal(disagree.exit_code, 1);
  assert.equal(disagree.reason, 'identity_row_binding_mismatch');

  const head = signBytes(JSON.stringify({ root: leaf, tree_size: 1 }), 'chit402-tree-head+jwt', key);
  const proofOnly = {
    schema: 'chit402.receipt_shell.v1',
    task_id: 'foreign-x402-example',
    inclusion: {
      leaf_hash: leaf,
      leaf_index: 0,
      proof: [],
      signed_head: { issuer_signature: { jws: head } },
    },
  };
  const viaProof = run({ rows: [row], receipt: proofOnly, history, offline: true });
  assert.equal(viaProof.receipt_join, 'recomputed', JSON.stringify(viaProof));
  const noProof = run({
    rows: [row],
    receipt: { schema: 'chit402.receipt_shell.v1', task_id: 'foreign-x402-example' },
    history,
    offline: true,
  });
  assert.equal(noProof.receipt_join, 'unavailable');
  assert.equal(noProof.reason, 'receipt_hash_unavailable');
  assert.equal(noProof.exit_code, 0);
});

test('T5 payment_key normalization, replay, and an uncheckable nonce', () => {
  const { key, history, receipt, leaf, row } = scene();
  const checksummed = holder({ key, asset: USDC, payer: PAYER });
  const ok = run({ rows: [row], receipt: checksummed, history, offline: true });
  assert.equal(ok.exit_code, 0, JSON.stringify(ok));

  const payerSol = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const solanaKey = syntheticIssuerKey('identity-rows solana');
  const solanaHistory = { entries: [historyEntry(solanaKey)] };
  const sig = '1'.repeat(64);
  const mint = 'So11111111111111111111111111111111111111112';
  const payer = payerSol;
  const solanaRef = `solana:${sig}`;
  const solanaReceipt = holder({
    key: solanaKey,
    ref: solanaRef,
    asset: mint,
    payer,
  });
  const solanaLeaf = receiptLeafHash(TASK, ROW);
  const solanaRow = sealRow(rowBody(solanaLeaf, {
    payment_key: {
      chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      tx_ref: sig,
      asset: mint,
      payer,
      auth_nonce: null,
    },
  }), solanaKey);
  assert.equal(run({ rows: [solanaRow], receipt: solanaReceipt, history: solanaHistory, offline: true }).exit_code, 0);
  const changed = sealRow(rowBody(solanaLeaf, {
    row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab',
    payment_key: {
      chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      tx_ref: sig,
      asset: mint,
      payer: payer.toLowerCase(),
      auth_nonce: null,
    },
  }), solanaKey);
  const caseFail = run({ rows: [changed], receipt: solanaReceipt, history: solanaHistory, offline: true });
  assert.equal(caseFail.exit_code, 1);
  assert.equal(caseFail.reason, 'identity_row_binding_mismatch');

  const replay = sealRow(rowBody('00'.repeat(32)), key);
  const replayed = run({ rows: [replay], receipt, history, offline: true });
  assert.equal(replayed.exit_code, 1);
  assert.equal(replayed.reason, 'identity_row_binding_mismatch');

  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const nonce = sealRow(rowBody(leaf, {
    row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    policy_hash: policy.policy_hash,
    payment_key: { ...rowBody(leaf).payment_key, auth_nonce: `0x${'aa'.repeat(32)}` },
  }), key);
  const unchecked = run({ rows: [nonce], policy, receipt, history, offline: true });
  assert.equal(unchecked.exit_code, 2);
  assert.equal(unchecked.reason, 'payment_key_not_checkable');
  assert.notEqual(unchecked.result, 'holds');
});

test('T6 typ swap, algorithm, and key window, including a retired key inside its window', async () => {
  const { key, history, receipt, leaf } = scene();
  const body = rowBody(leaf);
  const canonical = jcsCanonicalize(body);
  const swapped = {
    ...body,
    row_hash: sha256(canonical),
    signature: { alg: 'ES256', kid: key.kid, jws: signBytes(canonical, 'chit402-receipt+jwt', key) },
  };
  const typ = run({ rows: [swapped], receipt, history, offline: true });
  assert.equal(typ.exit_code, 1);

  const other = syntheticIssuerKey('identity-rows other slot');
  const rowJws = signBytes(canonical, 'chit402-identity-row+jwt', key);
  assert.equal(verifyIssuerJws(rowJws, key.publicJwk, { expectTyp: ISSUER_JWS_TYP.receipt }).reason, 'typ_mismatch');
  assert.equal(verifyIssuerJws(rowJws, key.publicJwk, { expectTyp: ISSUER_JWS_TYP.identityRow }).valid, true);
  assert.notEqual(verifyIssuerJws(signBytes('{}', 'chit402-identity-policy+jwt', other), other.publicJwk, { expectTyp: ISSUER_JWS_TYP.identityRow }).valid, true);

  const badAlg = sealRow(body, key);
  badAlg.signature.alg = 'RS256';
  assert.equal(run({ rows: [badAlg], receipt, history, offline: true }).exit_code, 1);

  const unknown = sealRow(body, syntheticIssuerKey('identity-rows unknown'));
  assert.equal(run({ rows: [unknown], receipt, history, offline: true }).reason, 'kid_not_in_history');

  const late = { entries: [historyEntry(key, { not_after: '2024-01-01T00:00:00Z', status: 'retired' })] };
  assert.equal(run({ rows: [sealRow(body, key)], receipt, history: late, offline: true }).reason, 'issued_after_not_after');
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const pinned = { ...body, policy_hash: policy.policy_hash };
  const pinnedCanonical = jcsCanonicalize(pinned);

  const revoked = { entries: [historyEntry(key, { status: 'revoked', revoked_at: '2024-01-01T00:00:00Z' })] };
  assert.equal(run({ rows: [sealRow(body, key)], receipt, history: revoked, offline: true }).reason, 'kid_revoked_before_issuance');

  const retired = { entries: [historyEntry(key, { status: 'retired', not_after: '2030-01-01T00:00:00Z' })] };
  const retiredRow = run({ rows: [sealRow(body, key)], receipt, history: retired, offline: true });
  assert.equal(retiredRow.exit_code, 0, JSON.stringify(retiredRow));
  const retiredPolicy = run({ rows: [sealRow(pinned, key, pinnedCanonical)], policy, receipt, history: retired, offline: true });
  assert.equal(retiredPolicy.exit_code, 0, JSON.stringify(retiredPolicy));
});

test('T7 canonical payload bytes, duplicate keys, and a lone surrogate', () => {
  const { key, history, receipt, leaf } = scene();
  const body = rowBody(leaf);
  const canonical = jcsCanonicalize(body);
  const parsed = JSON.parse(canonical);
  const flipped = {};
  for (const keyName of Object.keys(parsed).reverse()) flipped[keyName] = parsed[keyName];
  const reordered = JSON.stringify(flipped);
  assert.notEqual(reordered, canonical);
  const row = {
    ...body,
    row_hash: sha256(canonical),
    signature: { alg: 'ES256', kid: key.kid, jws: signBytes(reordered, 'chit402-identity-row+jwt', key) },
  };
  assert.equal(run({ rows: [row], receipt, history, offline: true }).reason, 'payload_not_canonical');

  const spaced = signBytes(`${canonical} `, 'chit402-identity-row+jwt', key);
  const spacedRow = { ...body, row_hash: sha256(canonical), signature: { alg: 'ES256', kid: key.kid, jws: spaced } };
  assert.equal(run({ rows: [spacedRow], receipt, history, offline: true }).exit_code, 1);

  const dup = '[{"schema":"x402.identity_row.v1","schema":"x402.identity_row.v1"}]';
  assert.equal(run({ rowsText: dup, receipt, history, offline: true }).reason, 'duplicate_json_key');
  const surrogate = '[{"schema":"x402.identity_row.v1","note":"\\uD800"}]';
  assert.equal(run({ rowsText: surrogate, receipt, history, offline: true }).reason, 'lone_surrogate');
  const policyDup = '{"schema":"chit402.identity_policy.v1","schema":"nope"}';
  assert.equal(run({ policyText: policyDup, receipt, history, offline: true }).exit_code, 1);
});

test('T8 an unknown schema cannot hide a known-schema row, and a renamed known row still fails', () => {
  const { key, history, receipt, leaf, policy } = scene();
  const bad = sealRow(rowBody(leaf), key);
  bad.canon = 'rfc8785';
  assert.equal(run({ rows: [bad], policy, receipt, history, offline: true }).exit_code, 1);
  const relabeled = { schema: 'x402.identity_row.v9', row_version: 9, alg: 'none' };
  const rejected = run({ rows: [relabeled], policy, receipt, history, offline: true });
  assert.equal(rejected.exit_code, 1);
  assert.equal(rejected.reason, 'unknown_row_schema_rejected');
  const noted = run({ rows: [relabeled], receipt, history, offline: true });
  assert.equal(noted.exit_code, 0);
  assert.equal(noted.not_checked_rows, 1);
});

test('T9 same-block order, a missing index, and a reorg', () => {
  const { key, history, receipt, leaf } = scene();
  const pay = { block_number: 10, block_hash: `0x${'11'.repeat(32)}`, tx_index: 4, log_index: 2 };
  function ordered(block, tx, log, hash = pay.block_hash) {
    const policy = sealPolicy(policyBody({
      trusted_row_kids: [key.kid],
      require_chain_recompute: true,
    }), key);
    const row = sealRow(rowBody(leaf, {
      policy_hash: policy.policy_hash,
      read_position: evmPosition(block, tx, log, hash),
      evidence: { class: 'onchain_event', digest: 'ff'.repeat(32), raw_ref: null },
    }), key);
    return run({ rows: [row], policy, receipt, history, offline: false, settlement: pay });
  }
  const before = ordered(10, 4, 1);
  assert.equal(before.result, 'fails', JSON.stringify(before));
  assert.equal(before.reason, 'revoked_before_settlement');
  assert.equal(before.exit_code, 1);
  const after = ordered(10, 4, 3);
  assert.equal(after.result, 'holds', JSON.stringify(after));
  assert.equal(after.exit_code, 0);
  assert.equal(after.assurance, 'chain_recomputed');
  const equal = ordered(10, 4, 2);
  assert.equal(equal.result, 'unverified');
  assert.equal(equal.reason, 'position_unreadable');
  assert.equal(equal.exit_code, 2);
  const reorg = ordered(10, 4, 3, `0x${'44'.repeat(32)}`);
  assert.equal(reorg.result, 'unverified');
  assert.equal(reorg.reason, 'rpc_disagreement');
  assert.equal(reorg.exit_code, 2);
});

test('T10 offline policy does not recompute chain state and does not open a socket', () => {
  const { key, history, receipt, leaf } = scene();
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: true }), key);
  const row = sealRow(rowBody(leaf, {
    policy_hash: policy.policy_hash,
    read_position: evmPosition(10, 1, 1),
  }), key);
  const offline = run({ rows: [row], policy, receipt, history, offline: true });
  assert.equal(offline.exit_code, 2, JSON.stringify(offline));
  assert.equal(offline.assurance, 'issuer_observed');
  assert.equal(offline.reason, 'offline_not_checked');
  assert.notEqual(offline.assurance, 'chain_recomputed');

  const author = run({
    rows: [row],
    policy,
    receipt,
    history,
    offline: false,
    settlement: { block_number: 10, block_hash: `0x${'99'.repeat(32)}`, tx_index: 1, log_index: 1 },
  });
  assert.notEqual(author.result, 'holds');
  assert.equal(author.exit_code, 2);

  const rows = writeTemp('rows.json', []);
  const policyFile = writeTemp('policy.json', policy);
  const cli = runCli([holderFixture, '--offline', '--identity-rows', rows, '--identity-policy', policyFile, '--json'], { traceNet: true });
  assert.equal(cli.calls.length, 0, cli.calls.join('\n') + cli.stderr);
  assert.equal(cli.status, 2);
});

test('T11 supersede only an unverified row, and a separate fails stays fails', () => {
  const { key, history, receipt, leaf } = scene();
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const fails = sealRow(rowBody(leaf, {
    row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    policy_hash: policy.policy_hash,
    verdict: 'fails',
    reason: 'registration_absent',
  }), key);
  const hides = sealRow(rowBody(leaf, {
    row_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    policy_hash: policy.policy_hash,
    supersedes_row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  }), key);
  const hidden = run({ rows: [fails, hides], receipt, history, offline: true });
  assert.equal(hidden.exit_code, 1);
  assert.equal(hidden.reason, 'malformed_row_chain');
  const hiddenPolicy = run({ rows: [fails, hides], policy, receipt, history, offline: true });
  assert.equal(hiddenPolicy.exit_code, 1);
  assert.equal(hiddenPolicy.reason, 'malformed_row_chain');

  const down = sealRow(rowBody(leaf, {
    row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    policy_hash: policy.policy_hash,
    verdict: 'unverified',
    reason: 'source_down',
  }), key);
  const retry = sealRow(rowBody(leaf, {
    row_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    policy_hash: policy.policy_hash,
    supersedes_row_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  }), key);
  const recovered = run({ rows: [down, retry], policy, receipt, history, offline: true });
  assert.equal(recovered.result, 'holds', JSON.stringify(recovered));
  assert.equal(recovered.exit_code, 0);

  const other = sealRow(rowBody(leaf, {
    row_id: 'cccccccccccccccccccccccccccccccc',
    policy_hash: policy.policy_hash,
    verdict: 'holds',
    reason: null,
  }), key);
  const sticky = run({ rows: [fails, other], policy, receipt, history, offline: true });
  assert.equal(sticky.result, 'fails');
  assert.equal(sticky.exit_code, 1);
  const info = run({ rows: [fails, other], receipt, history, offline: true });
  assert.equal(info.exit_code, 0);
  assert.equal(info.sources[0].effective, 'fails');

  const dangling = sealRow(rowBody(leaf, {
    row_id: 'dddddddddddddddddddddddddddddddd',
    supersedes_row_id: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  }), key);
  assert.equal(run({ rows: [dangling], receipt, history, offline: true }).reason, 'malformed_row_chain');
  const equiv = sealRow(rowBody(leaf, { verdict: 'fails', reason: 'mandate_expired' }), key);
  assert.equal(run({ rows: [sealRow(rowBody(leaf), key), equiv], receipt, history, offline: true }).reason, 'equivocating_row_id');
});

test('T12 exit 1 is never lowered, and an uncheckable policy result is exit 2', () => {
  const paymentInvalid = buildVerifyVerdict({
    version: '0.5.1',
    signatureChecked: true,
    signatureValid: false,
    errors: ['signature_invalid'],
    logInclusion: 'could_not_check',
    anchor: 'could_not_check',
  });
  const identity = {
    mode: 'enforced',
    assurance: 'issuer_observed',
    not_checked_rows: 0,
    receipt_join: 'recomputed',
    result: 'unverified',
    reason: 'source_timeout',
    exit_code: 2,
    policy_signed: true,
  };
  const merged = attachIdentityVerdict(paymentInvalid, identity);
  assert.equal(paymentInvalid.exit_code, 1);
  assert.equal(merged.exit_code, 1);
  assert.equal(merged.result, 'invalid');

  const { key, history, receipt, leaf } = scene();
  const forged = sealRow(rowBody(leaf), key);
  forged.signature.jws = `${forged.signature.jws.slice(0, -4)}AAAA`;
  const tampered = run({ rows: [forged], receipt, history, offline: true });
  assert.equal(tampered.exit_code, 1);
  const lines = humanVerdictLines(attachIdentityVerdict(
    buildVerifyVerdict({
      version: '0.5.1',
      signatureChecked: true,
      signatureValid: true,
      historyChecked: true,
      historyOk: true,
      payerRequired: true,
      payerOutcome: 'pass',
      logInclusion: 'pass',
      anchor: 'pass',
    }),
    tampered,
  ));
  assert.match(lines.join('\n'), /Payment: VERIFIED/);
  assert.match(lines.join('\n'), /Identity row: INVALID/);

  const mismatch = sealRow(rowBody(leaf, { policy_hash: '11'.repeat(32) }), key);
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const hashed = run({ rows: [mismatch], policy, receipt, history, offline: true });
  assert.equal(hashed.exit_code, 2);
  assert.equal(hashed.reason, 'policy_hash_mismatch');
  const unknownRule = sealPolicy(policyBody({ trusted_row_kids: [key.kid], combination_rule: 'majority' }), key);
  const ruled = run({ rows: [sealRow(rowBody(leaf), key)], policy: unknownRule, receipt, history, offline: true });
  assert.equal(ruled.exit_code, 2);
  assert.equal(ruled.reason, 'unknown_policy_rule');
});

test('T13 informational wording, unknown schemas, and an unsigned policy', () => {
  const { key, history, receipt, leaf, row } = scene();
  const info = run({ rows: [row], receipt, history, offline: true });
  const verdict = attachIdentityVerdict(buildVerifyVerdict({
    version: '0.5.1',
    signatureChecked: true,
    signatureValid: true,
    historyChecked: true,
    historyOk: true,
    payerRequired: true,
    payerOutcome: 'pass',
    logInclusion: 'pass',
    anchor: 'pass',
  }), info);
  const text = humanVerdictLines(verdict).join('\n');
  assert.equal(verdict.identity.mode, 'informational');
  assert.match(text, /Identity rows: informational only \(signatures and bindings checked; no policy applied\)/);
  const unknown = run({
    rows: [row, { schema: 'x402.other.v1' }],
    receipt,
    history,
    offline: true,
  });
  assert.equal(unknown.not_checked_rows, 1);
  const unknownLines = humanVerdictLines(attachIdentityVerdict(verdict, unknown)).join('\n');
  assert.match(unknownLines, /Identity rows not checked: 1 \(unknown schema\)/);

  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key, { signIt: false });
  const unsigned = run({ rows: [row], policy, receipt, history, offline: true });
  assert.equal(unsigned.policy_signed, false);
  assert.equal(unsigned.exit_code, 0, JSON.stringify(unsigned));
  const unsignedLines = humanVerdictLines(attachIdentityVerdict(verdict, unsigned)).join('\n');
  assert.match(unsignedLines, /policy: unsigned \(caller-supplied, not principal-pinned\)/);
});

test('T17 a public-shell payer lookup failure is unverified, and a disagreed sender exits 1', () => {
  const { key, history, leaf } = scene();
  const claims = {
    attested_at: '2024-06-01T00:01:00.000Z',
    iss: 'chit402',
    issued_at: '2024-06-01T00:00:00.000Z',
    log: { epoch: 1, leaf_hash: leaf, leaf_index: 0 },
    payment: {
      asset: USDC.toLowerCase(),
      gross_amount: '2000',
      payee: `0x${'22'.repeat(20)}`,
      rail: 'usdc',
      ref: REF,
      settled_amount: '2000',
    },
    task_id: TASK,
  };
  const shell = {
    schema: 'chit402.receipt_shell.v1',
    task_id: TASK,
    public_attestation: { jws: signBytes(publicReceiptPayload(claims), 'chit402-public-receipt+jwt', key) },
    inclusion: { leaf_hash: leaf },
  };
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const row = sealRow(rowBody(leaf, { policy_hash: policy.policy_hash }), key);
  const timeout = run({
    rows: [row],
    policy,
    receipt: shell,
    history,
    offline: false,
    settledPayer: { status: 'timeout' },
  });
  assert.equal(timeout.exit_code, 2, JSON.stringify(timeout));
  assert.equal(timeout.reason, 'source_timeout');
  assert.notEqual(timeout.exit_code, 1);

  const offline = run({ rows: [row], policy, receipt: shell, history, offline: true });
  assert.equal(offline.exit_code, 2);
  assert.equal(offline.reason, 'payment_key_not_checkable');

  const { receipt } = scene();
  const disagreed = run({
    rows: [row],
    policy,
    receipt,
    history,
    offline: false,
    settledPayer: { status: 'mismatch', payer: `0x${'99'.repeat(20)}` },
  });
  assert.equal(disagreed.exit_code, 1);
  assert.equal(disagreed.reason, 'identity_row_binding_mismatch');
});

test('a stripped book signature exits 1 and an unknown book algorithm does not', () => {
  const { key, history, receipt, row } = scene();
  const stripped = { ...receipt, book_chain: { ...receipt.book_chain, issuer_signature: { alg: 'ES256', kid: key.kid } } };
  delete stripped.inclusion;
  assert.equal(run({ rows: [row], receipt: stripped, history, offline: true }).exit_code, 1);
  const unknown = {
    ...receipt,
    book_chain: { ...receipt.book_chain, issuer_signature: { alg: 'RS256', kid: key.kid, jws: 'a.b.c' } },
    inclusion: undefined,
  };
  delete unknown.inclusion;
  const skipped = run({ rows: [row], receipt: unknown, history, offline: true });
  assert.equal(skipped.exit_code, 0);
  assert.equal(skipped.reason, 'receipt_hash_unavailable');
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid] }), key);
  const enforced = run({ rows: [row], policy, receipt: unknown, history, offline: true });
  assert.equal(enforced.exit_code, 2);
});

test('identity files that cannot be read exit 1', () => {
  const missing = runCli([holderFixture, '--offline', '--identity-rows', path.join(tmpdir(), 'no-such-identity-rows.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout + missing.stderr, /identity file|unreadable/i);
});
