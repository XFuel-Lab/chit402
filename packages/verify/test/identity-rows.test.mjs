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
  return signHeader({ alg: 'ES256', typ, kid: key.kid }, bytes, key);
}

function signHeader(header, bytes, key) {
  const encoded = Buffer.from(JSON.stringify(header)).toString('base64url');
  const input = `${encoded}.${Buffer.from(bytes).toString('base64url')}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function hexId(n) {
  return n.toString(16).padStart(32, '0');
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
  const stripped = { ...v10doc };
  delete stripped.issuer_signature;
  delete stripped.book_chain;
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

  const head = signBytes(JSON.stringify({ root: leaf, tree_size: 1, iat: IAT }), 'chit402-tree-head+jwt', key);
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

test('a present book signature that is stripped or not ES256 exits 1', () => {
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
  assert.equal(skipped.exit_code, 1);
  assert.equal(skipped.reason, 'signature_invalid');
  assert.equal(skipped.result, 'invalid');
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid] }), key);
  const enforced = run({ rows: [row], policy, receipt: unknown, history, offline: true });
  assert.equal(enforced.exit_code, 1);
  assert.equal(enforced.reason, 'signature_invalid');
});

test('identity files that cannot be read exit 1', () => {
  const missing = runCli([holderFixture, '--offline', '--identity-rows', path.join(tmpdir(), 'no-such-identity-rows.json')]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout + missing.stderr, /identity file|unreadable/i);
});

function paymentVerdict(exitCode, result) {
  return {
    exit_code: exitCode,
    result,
    reason: result === 'invalid' ? 'signature_invalid' : (result === 'could_not_check' ? 'log_unreachable' : null),
    message: 'payment',
    next_step: null,
  };
}

function identityVerdict(exitCode, result, reason) {
  return {
    mode: exitCode === 0 ? 'informational' : 'enforced',
    assurance: 'issuer_observed',
    not_checked_rows: 0,
    receipt_join: 'recomputed',
    result,
    reason,
    exit_code: exitCode,
  };
}

test('attachIdentityVerdict keeps exit 1 and takes exit 2 from either side', () => {
  const pay2id0 = attachIdentityVerdict(paymentVerdict(2, 'could_not_check'), identityVerdict(0, 'holds', null));
  assert.equal(pay2id0.exit_code, 2);
  assert.equal(pay2id0.result, 'could_not_check');

  const pay0id2 = attachIdentityVerdict(paymentVerdict(0, 'verified'), identityVerdict(2, 'unverified', 'source_timeout'));
  assert.equal(pay0id2.exit_code, 2);
  assert.equal(pay0id2.result, 'could_not_check');
  assert.equal(pay0id2.reason, 'source_timeout');

  const pay1id0 = attachIdentityVerdict(paymentVerdict(1, 'invalid'), identityVerdict(0, 'holds', null));
  assert.equal(pay1id0.exit_code, 1);
  assert.equal(pay1id0.result, 'invalid');

  const pay0id1 = attachIdentityVerdict(paymentVerdict(0, 'verified'), identityVerdict(1, 'invalid', 'signature_invalid'));
  assert.equal(pay0id1.exit_code, 1);
  assert.equal(pay0id1.result, 'invalid');
  assert.equal(pay0id1.reason, 'signature_invalid');
  assert.equal(pay0id1.message, 'The identity row does not verify.');

  const pay1id2 = attachIdentityVerdict(paymentVerdict(1, 'invalid'), identityVerdict(2, 'unverified', 'source_timeout'));
  assert.equal(pay1id2.exit_code, 1);
  assert.equal(pay1id2.result, 'invalid');
  assert.equal(pay1id2.reason, 'signature_invalid');

  const pay2id1 = attachIdentityVerdict(paymentVerdict(2, 'could_not_check'), identityVerdict(1, 'invalid', 'row_hash_mismatch'));
  assert.equal(pay2id1.exit_code, 1);
  assert.equal(pay2id1.result, 'invalid');
  assert.equal(pay2id1.reason, 'row_hash_mismatch');
});

test('identity file flags reject a missing path and a file past the cap', () => {
  const missingRows = runCli([holderFixture, '--offline', '--identity-rows']);
  assert.equal(missingRows.status, 1);
  assert.equal(missingRows.stdout, '');
  assert.match(missingRows.stderr, /--identity-rows needs a file/);
  const missingPolicy = runCli([holderFixture, '--offline', '--identity-policy']);
  assert.equal(missingPolicy.status, 1);
  assert.equal(missingPolicy.stdout, '');
  assert.match(missingPolicy.stderr, /--identity-policy needs a file/);
  const missingJson = runCli([holderFixture, '--offline', '--json', '--identity-rows']);
  assert.equal(missingJson.status, 1);
  const missingBody = JSON.parse(missingJson.stdout);
  assert.equal(missingBody.exit_code, 1);
  assert.equal(missingBody.reason, 'unreadable');
  assert.match(missingBody.message, /--identity-rows needs a file/);

  const rowsOver = writeTemp('rows-over.json', 'x'.repeat(2 * 1024 * 1024 + 1));
  const rowsExact = writeTemp('rows-exact.json', 'x'.repeat(2 * 1024 * 1024));
  const overRows = runCli([holderFixture, '--offline', '--identity-rows', rowsOver]);
  assert.equal(overRows.status, 1);
  assert.match(overRows.stderr, /too large/);
  const exactRows = runCli([holderFixture, '--offline', '--identity-rows', rowsExact]);
  assert.equal(exactRows.status, 1);
  assert.doesNotMatch(exactRows.stderr, /too large/);

  const policyOver = writeTemp('policy-over.json', 'y'.repeat(128 * 1024 + 1));
  const policyExact = writeTemp('policy-exact.json', 'y'.repeat(128 * 1024));
  const overPolicy = runCli([holderFixture, '--offline', '--identity-policy', policyOver]);
  assert.equal(overPolicy.status, 1);
  assert.match(overPolicy.stderr, /too large/);
  const exactPolicy = runCli([holderFixture, '--offline', '--identity-policy', policyExact]);
  assert.equal(exactPolicy.status, 1);
  assert.doesNotMatch(exactPolicy.stderr, /too large/);
});

test('an unverified issuer history file does not become an identity trust anchor', () => {
  const doc = JSON.parse(readFileSync(holderFixture, 'utf8'));
  const leaf = receiptLeafHash(doc.task_id, doc.book_chain.row_hash);
  const key = syntheticIssuerKey('identity-rows unverified history');
  const tx = doc.payment.ref.slice(doc.payment.ref.indexOf('0x')).toLowerCase();
  const row = sealRow(rowBody(leaf, {
    payment_key: {
      chain_id: 'eip155:8453',
      tx_ref: tx,
      asset: doc.payment.asset.toLowerCase(),
      payer: doc.caller_binding.payer_wallet.toLowerCase(),
      auth_nonce: null,
    },
  }), key);
  const historyFile = writeTemp('junk-history.json', { entries: [historyEntry(key)] });
  const rowsFile = writeTemp('rows.json', [row]);
  const out = runCli([holderFixture, '--offline', '--json', '--issuer-history', historyFile, '--identity-rows', rowsFile]);
  assert.equal(out.status, 1, out.stdout + out.stderr);
  const body = JSON.parse(out.stdout);
  assert.equal(body.exit_code, 1);
  assert.equal(body.identity.exit_code, 1);
  assert.equal(body.identity.result, 'invalid');
  assert.equal(body.identity.reason, 'kid_not_in_history');
});

test('identity headers refuse jku and jwk, and the row hash and outer signature must match', () => {
  const { key, history, receipt, leaf } = scene();
  const body = rowBody(leaf);
  const canonical = jcsCanonicalize(body);
  const withHint = (extra) => {
    const jws = signHeader({ alg: 'ES256', typ: 'chit402-identity-row+jwt', kid: key.kid, ...extra }, canonical, key);
    return { ...body, row_hash: sha256(canonical), signature: { alg: 'ES256', kid: key.kid, jws } };
  };
  const jku = run({ rows: [withHint({ jku: 'https://evil.example/jwks.json' })], receipt, history, offline: true });
  assert.equal(jku.exit_code, 1);
  assert.equal(jku.result, 'invalid');
  assert.equal(jku.reason, 'unsupported_header');
  const jwk = run({ rows: [withHint({ jwk: { kty: 'EC', crv: 'P-256' } })], receipt, history, offline: true });
  assert.equal(jwk.exit_code, 1);
  assert.equal(jwk.result, 'invalid');
  assert.equal(jwk.reason, 'unsupported_header');

  const hashed = sealRow(body, key);
  hashed.row_hash = '11'.repeat(32);
  const mismatch = run({ rows: [hashed], receipt, history, offline: true });
  assert.equal(mismatch.exit_code, 1);
  assert.equal(mismatch.result, 'invalid');
  assert.equal(mismatch.reason, 'row_hash_mismatch');

  const otherKid = syntheticIssuerKey('identity-rows header kid').kid;
  const kidJws = signHeader({ alg: 'ES256', typ: 'chit402-identity-row+jwt', kid: otherKid }, canonical, key);
  const kidRow = { ...body, row_hash: sha256(canonical), signature: { alg: 'ES256', kid: key.kid, jws: kidJws } };
  const kidOut = run({ rows: [kidRow], receipt, history, offline: true });
  assert.equal(kidOut.exit_code, 1);
  assert.equal(kidOut.result, 'invalid');
  assert.equal(kidOut.reason, 'signature_invalid');

  const algJws = signHeader({ alg: 'RS256', typ: 'chit402-identity-row+jwt', kid: key.kid }, canonical, key);
  const algRow = { ...body, row_hash: sha256(canonical), signature: { alg: 'ES256', kid: key.kid, jws: algJws } };
  const algOut = run({ rows: [algRow], receipt, history, offline: true });
  assert.equal(algOut.exit_code, 1);
  assert.equal(algOut.result, 'invalid');
  assert.equal(algOut.reason, 'signature_invalid');
});

test('row, policy, and chain caps exit 1 at the limit and not one step inside it', () => {
  const { key, history, receipt, leaf } = scene();
  const one = sealRow(rowBody(leaf), key);
  const sixtyFour = Array.from({ length: 64 }, () => one);
  const atRows = run({ rows: sixtyFour, receipt, history, offline: true });
  assert.equal(atRows.exit_code, 0, JSON.stringify(atRows));
  assert.equal(atRows.result, 'holds');
  const overRows = run({ rows: sixtyFour.concat([one]), receipt, history, offline: true });
  assert.equal(overRows.exit_code, 1);
  assert.equal(overRows.result, 'invalid');
  assert.equal(overRows.reason, 'identity_input_limit_exceeded');

  const huge = { ...one, evidence: { ...one.evidence, digest: 'f'.repeat(40 * 1024) } };
  const overByte = run({ rows: [huge], receipt, history, offline: true });
  assert.equal(overByte.exit_code, 1);
  assert.equal(overByte.reason, 'identity_input_limit_exceeded');
  const sized = (n) => sealRow(rowBody(leaf, {
    evidence: { class: 'issuer_observed', digest: 'f'.repeat(n), raw_ref: null },
  }), key);
  let lo = 1;
  let hi = 40000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const size = Buffer.byteLength(JSON.stringify(sized(mid)));
    if (size < 32 * 1024) lo = mid + 1;
    else hi = mid;
  }
  const under = sized(lo - 1);
  const justOver = sized(lo);
  const underSize = Buffer.byteLength(JSON.stringify(under));
  const overSize = Buffer.byteLength(JSON.stringify(justOver));
  assert.ok(underSize < 32 * 1024 && underSize >= 32 * 1024 - 4, String(underSize));
  assert.ok(overSize > 32 * 1024, String(overSize));
  const atByte = run({ rows: [under], receipt, history, offline: true });
  assert.equal(atByte.exit_code, 0, JSON.stringify(atByte));
  assert.notEqual(atByte.reason, 'identity_input_limit_exceeded');
  const exact = { ...under, issued_at: `${under.issued_at}${'x'.repeat(32 * 1024 - underSize)}` };
  assert.equal(Buffer.byteLength(JSON.stringify(exact)), 32 * 1024);
  const atExact = run({ rows: [exact], receipt, history, offline: true });
  assert.equal(atExact.exit_code, 1);
  assert.equal(atExact.reason, 'invalid_row_schema');
  const pastByte = run({ rows: [justOver], receipt, history, offline: true });
  assert.equal(pastByte.exit_code, 1);
  assert.equal(pastByte.reason, 'identity_input_limit_exceeded');

  const policyExact = `{${' '.repeat(128 * 1024 - 2)}}`;
  const policyOver = `{${' '.repeat(128 * 1024 - 1)}}`;
  assert.equal(Buffer.byteLength(policyExact), 128 * 1024);
  assert.equal(Buffer.byteLength(policyOver), 128 * 1024 + 1);
  const atPolicy = run({ policyText: policyExact, rows: [one], receipt, history, offline: true });
  assert.equal(atPolicy.exit_code, 1);
  assert.equal(atPolicy.reason, 'invalid_policy');
  const pastPolicy = run({ policyText: policyOver, rows: [one], receipt, history, offline: true });
  assert.equal(pastPolicy.exit_code, 1);
  assert.equal(pastPolicy.result, 'invalid');
  assert.equal(pastPolicy.reason, 'identity_input_limit_exceeded');

  const rowsExact = `[${' '.repeat(2 * 1024 * 1024 - 2)}]`;
  const rowsOver = `[${' '.repeat(2 * 1024 * 1024 - 1)}]`;
  assert.equal(Buffer.byteLength(rowsExact), 2 * 1024 * 1024);
  const atFile = run({ rowsText: rowsExact, receipt, history, offline: true });
  assert.notEqual(atFile.reason, 'identity_input_limit_exceeded');
  const pastFile = run({ rowsText: rowsOver, receipt, history, offline: true });
  assert.equal(pastFile.exit_code, 1);
  assert.equal(pastFile.reason, 'identity_input_limit_exceeded');
});

test('a lone surrogate in the rows file exits 1', () => {
  const { history, receipt } = scene();
  const surrogate = '[{"schema":"x402.identity_row.v1","note":"\\uD800"}]';
  const out = run({ rowsText: surrogate, receipt, history, offline: true });
  assert.equal(out.exit_code, 1);
  assert.equal(out.result, 'invalid');
  assert.equal(out.reason, 'lone_surrogate');
});

test('present book, inclusion, and attestation failures exit 1', () => {
  const { key, history, receipt, leaf, row } = scene();
  const badBook = holder({ key });
  const parts = badBook.book_chain.issuer_signature.jws.split('.');
  badBook.book_chain.issuer_signature.jws = `${parts[0]}.${parts[1]}.${Buffer.alloc(64, 7).toString('base64url')}`;
  const bookSig = run({ rows: [row], receipt: badBook, history, offline: true });
  assert.equal(bookSig.exit_code, 1);
  assert.equal(bookSig.result, 'invalid');
  assert.equal(bookSig.reason, 'signature_invalid');

  const outerHash = holder({ key });
  outerHash.book_chain.row_hash = '00'.repeat(32);
  const bookHash = run({ rows: [row], receipt: outerHash, history, offline: true });
  assert.equal(bookHash.exit_code, 1);
  assert.equal(bookHash.result, 'invalid');
  assert.equal(bookHash.reason, 'identity_row_binding_mismatch');

  const taskBook = holder({ key });
  const otherTask = 'xfuel-00000000-0000-4000-8000-0000000000bb';
  const otherBook = { schema: 'chit402.book_seq.v1', task_id: otherTask, row_hash: ROW };
  taskBook.book_chain.issuer_signature.jws = signBytes(JSON.stringify(otherBook), 'chit402-book-seq+jwt', key);
  const bookTask = run({ rows: [row], receipt: taskBook, history, offline: true });
  assert.equal(bookTask.exit_code, 1);
  assert.equal(bookTask.result, 'invalid');
  assert.equal(bookTask.reason, 'identity_row_binding_mismatch');

  const outerTask = holder({ key });
  outerTask.task_id = otherTask;
  const taskOuter = run({ rows: [row], receipt: outerTask, history, offline: true });
  assert.equal(taskOuter.exit_code, 1);
  assert.equal(taskOuter.result, 'invalid');
  assert.equal(taskOuter.reason, 'identity_row_binding_mismatch');

  const bare = holder({ key });
  delete bare.issuer_signature;
  delete bare.inclusion;
  bare.task_id = otherTask;
  const barePolicy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const bareRow = sealRow(rowBody(leaf, { policy_hash: barePolicy.policy_hash }), key);
  const adopted = run({
    rows: [bareRow],
    policy: barePolicy,
    receipt: bare,
    history: null,
    jwks: { keys: [key.publicJwk] },
    offline: true,
  });
  assert.equal(adopted.exit_code, 1);
  assert.equal(adopted.result, 'invalid');
  assert.equal(adopted.reason, 'identity_row_binding_mismatch');

  const otherLeaf = receiptLeafHash(TASK, 'cd'.repeat(32));
  const head = signBytes(JSON.stringify({ root: otherLeaf, tree_size: 1, iat: IAT }), 'chit402-tree-head+jwt', key);
  const split = holder({ key });
  split.inclusion = {
    leaf: otherLeaf,
    leaf_hash: otherLeaf,
    leaf_index: 0,
    proof: [],
    signed_head: { issuer_signature: { jws: head } },
  };
  const disagree = run({ rows: [row], receipt: split, history, offline: true });
  assert.equal(disagree.exit_code, 1);
  assert.equal(disagree.result, 'invalid');
  assert.equal(disagree.reason, 'identity_row_binding_mismatch');

  const wrongRoot = 'ee'.repeat(32);
  const badHead = signBytes(JSON.stringify({ root: wrongRoot, tree_size: 1, iat: IAT }), 'chit402-tree-head+jwt', key);
  const proof = {
    inclusion: {
      leaf,
      leaf_hash: leaf,
      leaf_index: 0,
      proof: [],
      signed_head: { issuer_signature: { jws: badHead } },
    },
  };
  const merkle = run({ rows: [row], receipt: proof, history, offline: true });
  assert.equal(merkle.exit_code, 1);
  assert.equal(merkle.result, 'invalid');
  assert.equal(merkle.reason, 'identity_row_binding_mismatch');

  const untimed = signBytes(JSON.stringify({ root: leaf, tree_size: 1 }), 'chit402-tree-head+jwt', key);
  const missingTime = run({
    rows: [row],
    receipt: { inclusion: { leaf, leaf_index: 0, proof: [], signed_head: { issuer_signature: { jws: untimed } } } },
    history,
    offline: true,
  });
  assert.equal(missingTime.exit_code, 1);
  assert.equal(missingTime.reason, 'issued_at_missing');

  const later = Math.floor(Date.parse('2024-07-01T00:00:00Z') / 1000);
  const lateHead = signBytes(JSON.stringify({ root: leaf, tree_size: 1, iat: later }), 'chit402-tree-head+jwt', key);
  const retired = { entries: [historyEntry(key, { status: 'retired', not_after: '2024-06-01T00:00:00Z' })] };
  const windowed = holder({ key });
  windowed.inclusion = {
    leaf,
    leaf_index: 0,
    proof: [],
    signed_head: { issuer_signature: { jws: lateHead } },
  };
  const headWindow = run({ rows: [row], receipt: windowed, history: retired, offline: true });
  assert.equal(headWindow.exit_code, 1);
  assert.equal(headWindow.result, 'invalid');
  assert.equal(headWindow.reason, 'issued_after_not_after');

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
  const attestation = signBytes(publicReceiptPayload(claims), 'chit402-public-receipt+jwt', key);
  const attParts = attestation.split('.');
  const forged = `${attParts[0]}.${attParts[1]}.${Buffer.alloc(64, 9).toString('base64url')}`;
  const att = run({
    rows: [row],
    receipt: { schema: 'chit402.receipt_shell.v1', public_attestation: { jws: forged } },
    history,
    offline: true,
  });
  assert.equal(att.exit_code, 1);
  assert.equal(att.result, 'invalid');
  assert.equal(att.reason, 'signature_invalid');
  const attHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'chit402-public-receipt+jwt', kid: key.kid })).toString('base64url');
  const attAlg = run({
    rows: [row],
    receipt: { public_attestation: { jws: `${attHeader}.${attParts[1]}.${attParts[2]}` } },
    history,
    offline: true,
  });
  assert.equal(attAlg.exit_code, 1);
  assert.equal(attAlg.result, 'invalid');
  assert.equal(attAlg.reason, 'signature_invalid');

  const payParts = receipt.issuer_signature.jws.split('.');
  const payHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'chit402-receipt+jwt', kid: key.kid })).toString('base64url');
  const payAlg = run({
    rows: [row],
    receipt: { issuer_signature: { alg: 'HS256', kid: key.kid, jws: `${payHeader}.${payParts[1]}.${payParts[2]}` } },
    history,
    offline: true,
  });
  assert.equal(payAlg.exit_code, 1);
  assert.equal(payAlg.result, 'invalid');
  assert.equal(payAlg.reason, 'signature_invalid');

  const unsigned = run({
    rows: [row],
    receipt: { inclusion: { leaf: 'aa'.repeat(32), leaf_hash: 'bb'.repeat(32) } },
    history,
    offline: true,
  });
  assert.equal(unsigned.exit_code, 1);
  assert.equal(unsigned.result, 'invalid');
  assert.equal(unsigned.reason, 'identity_row_binding_mismatch');
  const quiet = run({
    rows: [row],
    receipt: { inclusion: { leaf: 'aa'.repeat(32), leaf_hash: 'aa'.repeat(32) } },
    history,
    offline: true,
  });
  assert.equal(quiet.exit_code, 0);
  assert.equal(quiet.reason, 'receipt_hash_unavailable');
});

test('Solana payment fields stay case sensitive and EVM fields fold', () => {
  const payer = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const mint = 'So11111111111111111111111111111111111111112';
  const sig = `${'1'.repeat(63)}A`;
  const key = syntheticIssuerKey('identity-rows solana tx case');
  const history = { entries: [historyEntry(key)] };
  const receipt = holder({ key, ref: `solana:${sig}`, asset: mint, payer });
  const leaf = receiptLeafHash(TASK, ROW);
  const flipped = sealRow(rowBody(leaf, {
    payment_key: {
      chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      tx_ref: `${'1'.repeat(63)}a`,
      asset: mint,
      payer,
      auth_nonce: null,
    },
  }), key);
  const txCase = run({ rows: [flipped], receipt, history, offline: true });
  assert.equal(txCase.exit_code, 1);
  assert.equal(txCase.result, 'invalid');
  assert.equal(txCase.reason, 'identity_row_binding_mismatch');

  const { key: evmKey, history: evmHistory, leaf: evmLeaf } = scene();
  const upper = holder({ key: evmKey, ref: `base:0x${'AB'.repeat(32)}`, asset: USDC, payer: PAYER });
  const folded = sealRow(rowBody(evmLeaf), evmKey);
  const evm = run({ rows: [folded], receipt: upper, history: evmHistory, offline: true });
  assert.equal(evm.exit_code, 0, JSON.stringify(evm));
  assert.equal(evm.result, 'holds');
});

test('parseRow rejects an unknown field, a holds reason, an unknown fail, a foreign canon, and a bad nonce', () => {
  const { key, history, receipt, leaf } = scene();
  const sealed = sealRow(rowBody(leaf), key);
  const cases = [
    { ...sealed, extra: 1 },
    { ...sealed, reason: 'scope_exceeded' },
    { ...sealed, verdict: 'fails', reason: 'not_a_real_fail' },
    { ...sealed, canon: 'rfc8785' },
    { ...sealed, payment_key: { ...sealed.payment_key, auth_nonce: '' } },
    { ...sealed, payment_key: { ...sealed.payment_key, auth_nonce: 'hello' } },
    { ...sealed, payment_key: { ...sealed.payment_key, auth_nonce: `0x${'AA'.repeat(32)}` } },
    { ...sealed, payment_key: { ...sealed.payment_key, auth_nonce: `0x${'a'.repeat(63)}` } },
  ];
  for (const item of cases) {
    const out = run({ rows: [item], receipt, history, offline: true });
    assert.equal(out.exit_code, 1, JSON.stringify(item.payment_key || item));
    assert.equal(out.result, 'invalid');
    assert.equal(out.reason, 'invalid_row_schema');
  }
});

test('a policy signature must be ES256, match its hash and header, and not use the row allowlist', () => {
  const { key, history, receipt, leaf, row } = scene();
  for (const alg of ['none', 'HS256', 'RS256', 'EIP191']) {
    const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid] }), key, { signIt: true, alg });
    const out = run({ rows: [row], policy, receipt, history, offline: true });
    assert.equal(out.exit_code, 1, alg);
    assert.equal(out.result, 'invalid');
    assert.equal(out.reason, 'signature_invalid');
    assert.notEqual(out.policy_signed, true);
  }

  const signed = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key, { signIt: true });
  const hashed = { ...signed, policy_hash: '11'.repeat(32) };
  const hashOut = run({ rows: [row], policy: hashed, receipt, history, offline: true });
  assert.equal(hashOut.exit_code, 1);
  assert.equal(hashOut.result, 'invalid');
  assert.equal(hashOut.reason, 'invalid_policy');

  const body = policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false });
  const canonical = jcsCanonicalize(body);
  const otherKid = syntheticIssuerKey('policy header kid').kid;
  const kidJws = signHeader({ alg: 'ES256', typ: 'chit402-identity-policy+jwt', kid: otherKid }, canonical, key);
  const kidPolicy = { ...body, policy_hash: sha256(canonical), principal_signature: { alg: 'ES256', kid: key.kid, jws: kidJws } };
  const kidOut = run({ rows: [row], policy: kidPolicy, receipt, history, offline: true });
  assert.equal(kidOut.exit_code, 1);
  assert.equal(kidOut.result, 'invalid');
  assert.equal(kidOut.reason, 'signature_invalid');
  const algJws = signHeader({ alg: 'RS256', typ: 'chit402-identity-policy+jwt', kid: key.kid }, canonical, key);
  const algPolicy = { ...body, policy_hash: sha256(canonical), principal_signature: { alg: 'ES256', kid: key.kid, jws: algJws } };
  const algOut = run({ rows: [row], policy: algPolicy, receipt, history, offline: true });
  assert.equal(algOut.exit_code, 1);
  assert.equal(algOut.reason, 'signature_invalid');

  const principal = syntheticIssuerKey('policy principal');
  const rowKey = syntheticIssuerKey('policy row signer');
  const both = { entries: [historyEntry(principal), historyEntry(rowKey)] };
  const allowed = sealPolicy(policyBody({
    trusted_row_kids: [rowKey.kid],
    require_chain_recompute: false,
  }), principal, { signIt: true });
  const signedRow = sealRow(rowBody(leaf, { policy_hash: allowed.policy_hash }), rowKey);
  const principalReceipt = holder({ key: principal });
  const separated = run({ rows: [signedRow], policy: allowed, receipt: principalReceipt, history: both, offline: true });
  assert.equal(separated.exit_code, 0, JSON.stringify(separated));
  assert.equal(separated.result, 'holds');
  assert.equal(separated.policy_signed, true);

  const empty = sealPolicy(policyBody({ trusted_row_kids: [], require_chain_recompute: false }), key, { signIt: true });
  const closed = sealRow(rowBody(leaf, { policy_hash: empty.policy_hash }), key);
  const closedOut = run({ rows: [closed], policy: empty, receipt, history, offline: true });
  assert.equal(closedOut.exit_code, 1);
  assert.equal(closedOut.result, 'invalid');
  assert.equal(closedOut.reason, 'kid_not_in_history');
  assert.equal(closedOut.policy_signed, true);

  const outsider = syntheticIssuerKey('not on the allowlist');
  const listed = sealPolicy(policyBody({
    trusted_row_kids: [outsider.kid],
    require_chain_recompute: false,
  }), key, { signIt: true });
  const denied = run({
    rows: [sealRow(rowBody(leaf, { policy_hash: listed.policy_hash }), key)],
    policy: listed,
    receipt,
    history,
    offline: true,
  });
  assert.equal(denied.exit_code, 1);
  assert.equal(denied.reason, 'kid_not_in_history');
  assert.equal(denied.policy_signed, true);

  const open = { entries: [historyEntry(key, { status: 'retired', not_after: null })] };
  const retired = run({ rows: [sealRow(rowBody(leaf), key)], receipt, history: open, offline: true });
  assert.equal(retired.exit_code, 1);
  assert.equal(retired.result, 'invalid');
  assert.equal(retired.reason, 'issued_after_not_after');
  const active = run({ rows: [sealRow(rowBody(leaf), key)], receipt, history, offline: true });
  assert.equal(active.exit_code, 0, JSON.stringify(active));
});

test('supersede stays inside one signer, one source, and an unverified target', () => {
  const sourceA = `eip155:8453:0x${'11'.repeat(20)}`;
  const sourceB = `eip155:8453:0x${'22'.repeat(20)}`;
  const { key, history, receipt, leaf } = scene();
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const unverified = (id, patch) => sealRow(rowBody(leaf, {
    row_id: hexId(id),
    policy_hash: policy.policy_hash,
    verdict: 'unverified',
    reason: 'source_down',
    ...patch,
  }), key);
  const crossSource = run({
    rows: [
      unverified(1, { source: { kind: 'erc8004_registry', id: sourceA, impl: null } }),
      unverified(2, {
        source: { kind: 'erc8004_registry', id: sourceB, impl: null },
        supersedes_row_id: hexId(1),
      }),
    ],
    policy,
    receipt,
    history,
    offline: true,
  });
  assert.equal(crossSource.exit_code, 1);
  assert.equal(crossSource.result, 'invalid');
  assert.equal(crossSource.reason, 'malformed_row_chain');

  const other = syntheticIssuerKey('supersede other signer');
  const shared = { entries: [historyEntry(key), historyEntry(other)] };
  const allow = sealPolicy(policyBody({
    trusted_row_kids: [key.kid, other.kid],
    require_chain_recompute: false,
  }), key);
  const target = unverified(1, { policy_hash: allow.policy_hash });
  const child = sealRow(rowBody(leaf, {
    row_id: hexId(2),
    policy_hash: allow.policy_hash,
    verdict: 'unverified',
    reason: 'source_down',
    supersedes_row_id: hexId(1),
  }), other);
  const crossSigner = run({ rows: [target, child], policy: allow, receipt, history: shared, offline: true });
  assert.equal(crossSigner.exit_code, 1);
  assert.equal(crossSigner.reason, 'malformed_row_chain');

  const holdsTarget = sealRow(rowBody(leaf, { row_id: hexId(3), policy_hash: policy.policy_hash }), key);
  const holdsChild = sealRow(rowBody(leaf, {
    row_id: hexId(4),
    policy_hash: policy.policy_hash,
    supersedes_row_id: hexId(3),
  }), key);
  const holdsChain = run({ rows: [holdsTarget, holdsChild], receipt, history, offline: true });
  assert.equal(holdsChain.exit_code, 1);
  assert.equal(holdsChain.result, 'invalid');
  assert.equal(holdsChain.reason, 'malformed_row_chain');

  const nonce = `0x${'ab'.repeat(32)}`;
  const pay = { ...rowBody(leaf).payment_key, auth_nonce: nonce };
  const failed = sealRow(rowBody(leaf, {
    row_id: hexId(5),
    policy_hash: policy.policy_hash,
    verdict: 'fails',
    reason: 'registration_absent',
    payment_key: pay,
  }), key);
  const hides = sealRow(rowBody(leaf, {
    row_id: hexId(6),
    policy_hash: policy.policy_hash,
    supersedes_row_id: hexId(5),
    payment_key: pay,
  }), key);
  const hidden = run({ rows: [failed, hides], policy, receipt, history, offline: true });
  assert.equal(hidden.exit_code, 1);
  assert.equal(hidden.result, 'invalid');
  assert.equal(hidden.reason, 'malformed_row_chain');

  const chain = (length) => {
    const rows = [];
    for (let i = 0; i < length; i += 1) {
      rows.push(unverified(100 + i, { supersedes_row_id: i === 0 ? null : hexId(100 + i - 1) }));
    }
    return rows;
  };
  const atDepth = run({ rows: chain(17), policy, receipt, history, offline: true });
  assert.equal(atDepth.exit_code, 2, JSON.stringify(atDepth));
  assert.equal(atDepth.result, 'unverified');
  assert.equal(atDepth.reason, 'source_down');
  const pastDepth = run({ rows: chain(18), policy, receipt, history, offline: true });
  assert.equal(pastDepth.exit_code, 1);
  assert.equal(pastDepth.result, 'invalid');
  assert.equal(pastDepth.reason, 'identity_input_limit_exceeded');
});

test('conflicting heads are rpc_disagreement', () => {
  const { key, history, receipt, leaf } = scene();
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const holds = sealRow(rowBody(leaf, { row_id: hexId(1), policy_hash: policy.policy_hash }), key);
  const gap = sealRow(rowBody(leaf, {
    row_id: hexId(2),
    policy_hash: policy.policy_hash,
    verdict: 'unverified',
    reason: 'source_down',
  }), key);
  const out = run({ rows: [holds, gap], policy, receipt, history, offline: true });
  assert.equal(out.exit_code, 2);
  assert.equal(out.result, 'unverified');
  assert.equal(out.reason, 'rpc_disagreement');
});

test('position checks use the signed verdict, the anchor block, and a strict lag', () => {
  const source = { kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}` };
  const { key, history, receipt, leaf } = scene();
  const settlement = {
    block_number: 15,
    block_hash: `0x${'11'.repeat(32)}`,
    tx_index: 1,
    log_index: 2,
    slot: 20,
  };
  const runAt = (patch, policyPatch = {}, settle = settlement) => {
    const policy = sealPolicy(policyBody({
      trusted_row_kids: [key.kid],
      require_chain_recompute: true,
      required_sources: [{ ...source, max_lag_blocks: 5 }],
      ...policyPatch,
    }), key);
    const row = sealRow(rowBody(leaf, { policy_hash: policy.policy_hash, ...patch }), key);
    return run({ rows: [row], policy, receipt, history, offline: true, settlement: settle });
  };

  const clock = runAt({ read_position: observedPosition() });
  assert.equal(clock.exit_code, 2);
  assert.equal(clock.result, 'unverified');
  assert.equal(clock.reason, 'clock_order_disallowed');

  const anchored = (block) => ({
    form: 'anchored_offchain',
    anchor_chain_id: 'eip155:8453',
    anchor_block_number: block,
    anchor_block_hash: `0x${'55'.repeat(32)}`,
    anchor_tx_hash: `0x${'66'.repeat(32)}`,
    log_root: 'aa'.repeat(32),
    leaf_hash: 'bb'.repeat(32),
    statement_hash: 'cc'.repeat(32),
  });
  const state = (block, hash = `0x${'11'.repeat(32)}`) => ({
    form: 'evm_state',
    chain_id: 'eip155:8453',
    block_number: block,
    block_hash: hash,
  });
  const fresh = { reference: 'settlement_position', max_lag_blocks: null, max_lag_slots: null, max_age_seconds: null };
  const stateEdge = runAt({ read_position: state(10), freshness: fresh });
  assert.equal(stateEdge.exit_code, 0, JSON.stringify(stateEdge));
  assert.equal(stateEdge.result, 'holds');
  const stateStale = runAt({ read_position: state(9), freshness: fresh });
  assert.equal(stateStale.exit_code, 2);
  assert.equal(stateStale.result, 'unverified');
  assert.equal(stateStale.reason, 'stale_read');
  const anchorEdge = runAt({ read_position: anchored(10), freshness: fresh });
  assert.equal(anchorEdge.exit_code, 0, JSON.stringify(anchorEdge));
  assert.equal(anchorEdge.result, 'holds');
  const anchorStale = runAt({ read_position: anchored(9), freshness: fresh });
  assert.equal(anchorStale.exit_code, 2);
  assert.equal(anchorStale.reason, 'stale_read');

  const reorg = runAt({ read_position: state(15, `0x${'22'.repeat(32)}`), freshness: fresh });
  assert.equal(reorg.exit_code, 2);
  assert.equal(reorg.result, 'unverified');
  assert.equal(reorg.reason, 'rpc_disagreement');

  const scope = runAt({
    verdict: 'fails',
    reason: 'scope_exceeded',
    read_position: evmPosition(20, 1, 4),
  });
  assert.equal(scope.exit_code, 1);
  assert.equal(scope.result, 'fails');
  assert.equal(scope.reason, 'scope_exceeded');
  const gap = runAt({
    verdict: 'unverified',
    reason: 'payment_key_not_checkable',
    read_position: evmPosition(20, 1, 4),
  });
  assert.equal(gap.exit_code, 2);
  assert.equal(gap.result, 'unverified');
  assert.equal(gap.reason, 'payment_key_not_checkable');

  const aged = (observedAt, maxAge) => runAt(
    {
      issued_at: '2024-01-01T00:00:00Z',
      read_position: { ...observedPosition(), observed_at: observedAt },
      freshness: fresh,
    },
    { required_sources: [{ ...source, max_lag_blocks: null, max_age_seconds: maxAge }] },
    { ...settlement, observed_at: '2024-06-01T00:00:00Z' },
  );
  const ageEdge = aged('2024-06-01T00:00:10Z', 10);
  assert.equal(ageEdge.exit_code, 2);
  assert.equal(ageEdge.result, 'unverified');
  assert.equal(ageEdge.reason, 'clock_order_disallowed');
  const ageStale = aged('2024-06-01T00:00:11Z', 10);
  assert.equal(ageStale.exit_code, 2);
  assert.equal(ageStale.result, 'unverified');
  assert.equal(ageStale.reason, 'stale_read');
  const issuedIgnored = runAt(
    { issued_at: '2024-01-01T00:00:00Z', read_position: state(14), freshness: fresh },
    { required_sources: [{ ...source, max_lag_blocks: null, max_age_seconds: 1 }] },
    { ...settlement, observed_at: '2024-06-01T00:00:00Z' },
  );
  assert.equal(issuedIgnored.exit_code, 2, JSON.stringify(issuedIgnored));
  assert.equal(issuedIgnored.result, 'unverified');
  assert.equal(issuedIgnored.reason, 'position_unreadable');

  const solanaAt = (slot) => ({
    form: 'solana',
    cluster: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    slot,
    signature: '1'.repeat(64),
    block_hash: '1'.repeat(32),
    tx_index: 1,
    instruction_index: 0,
  });
  const slotted = (slot) => runAt(
    { read_position: solanaAt(slot), freshness: fresh },
    { required_sources: [{ ...source, max_lag_blocks: null, max_lag_slots: 5 }] },
    { ...settlement, slot: 20 },
  );
  const slotEdge = slotted(15);
  assert.equal(slotEdge.exit_code, 0, JSON.stringify(slotEdge));
  assert.equal(slotEdge.result, 'holds');
  const slotStale = slotted(14);
  assert.equal(slotStale.exit_code, 2);
  assert.equal(slotStale.reason, 'stale_read');
});

test('subject_mismatch exits 1 and keeps Solana payer case', () => {
  const { key, history, receipt, leaf } = scene();
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const other = `0x${'99'.repeat(20)}`;
  const mismatched = sealRow(rowBody(leaf, {
    policy_hash: policy.policy_hash,
    subject: {
      kind: 'wallet',
      id: other,
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: other },
    },
  }), key);
  const out = run({ rows: [mismatched], policy, receipt, history, offline: true });
  assert.equal(out.exit_code, 1);
  assert.equal(out.result, 'fails');
  assert.equal(out.reason, 'subject_mismatch');

  const checksummed = sealRow(rowBody(leaf, {
    policy_hash: policy.policy_hash,
    subject: {
      kind: 'wallet',
      id: PAYER,
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: PAYER },
    },
  }), key);
  const folded = run({ rows: [checksummed], policy, receipt, history, offline: true });
  assert.equal(folded.exit_code, 0, JSON.stringify(folded));
  assert.equal(folded.result, 'holds');

  const payer = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
  const mint = 'So11111111111111111111111111111111111111112';
  const sig = '1'.repeat(64);
  const solanaKey = syntheticIssuerKey('identity-rows subject case');
  const solanaHistory = { entries: [historyEntry(solanaKey)] };
  const solanaReceipt = holder({ key: solanaKey, ref: `solana:${sig}`, asset: mint, payer });
  const solanaLeaf = receiptLeafHash(TASK, ROW);
  const solanaPolicy = sealPolicy(policyBody({
    trusted_row_kids: [solanaKey.kid],
    require_chain_recompute: false,
  }), solanaKey);
  const lowered = sealRow(rowBody(solanaLeaf, {
    policy_hash: solanaPolicy.policy_hash,
    payment_key: {
      chain_id: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
      tx_ref: sig,
      asset: mint,
      payer,
      auth_nonce: null,
    },
    subject: {
      kind: 'wallet',
      id: payer.toLowerCase(),
      payer_link: { method: 'erc8004:getAgentWallet', resolved_payer: payer.toLowerCase() },
    },
  }), solanaKey);
  const caseFail = run({
    rows: [lowered],
    policy: solanaPolicy,
    receipt: solanaReceipt,
    history: solanaHistory,
    offline: true,
  });
  assert.equal(caseFail.exit_code, 1);
  assert.equal(caseFail.result, 'fails');
  assert.equal(caseFail.reason, 'subject_mismatch');
});

function flipSignatureByte(jws) {
  const parts = jws.split('.');
  const raw = Buffer.from(parts[2], 'base64url');
  raw[0] ^= 1;
  parts[2] = raw.toString('base64url');
  return parts.join('.');
}

function headerAlg(jws, alg) {
  const parts = jws.split('.');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  header.alg = alg;
  parts[0] = Buffer.from(JSON.stringify(header)).toString('base64url');
  return parts.join('.');
}

function paymentClaims() {
  return {
    task_id: TASK,
    payload_version: 7,
    iat: IAT,
    payment: { rail: 'usdc', ref: REF, asset: USDC, gross_amount: '2000' },
    caller_binding: { payer_wallet: PAYER },
  };
}

function publicClaims(leaf) {
  return {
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
}

test('a published_at tree head verifies, and a head with no time exits 1', () => {
  const { key, history, leaf, row } = scene();
  const published = signBytes(JSON.stringify({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: leaf,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  }), 'chit402-tree-head+jwt', key);
  const shell = {
    schema: 'chit402.receipt_shell.v1',
    task_id: 'foreign-x402-example',
    inclusion: {
      leaf,
      leaf_index: 0,
      proof: [],
      signed_head: { issuer_signature: { jws: published } },
    },
  };
  const joined = run({ rows: [row], receipt: shell, history, offline: true });
  assert.equal(joined.exit_code, 0, JSON.stringify(joined));
  assert.equal(joined.result, 'holds');
  assert.equal(joined.reason, null);
  assert.equal(joined.receipt_join, 'recomputed');
  const payload = JSON.parse(Buffer.from(published.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(payload.issued_at, undefined);
  assert.equal(payload.iat, undefined);
  assert.equal(typeof payload.published_at, 'string');

  const untimed = signBytes(JSON.stringify({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: leaf,
    tree_size: 1,
  }), 'chit402-tree-head+jwt', key);
  const missing = {
    inclusion: {
      leaf,
      leaf_index: 0,
      proof: [],
      signed_head: { issuer_signature: { jws: untimed } },
    },
  };
  const withHistory = run({ rows: [row], receipt: missing, history, offline: true });
  assert.equal(withHistory.exit_code, 1);
  assert.equal(withHistory.result, 'invalid');
  assert.equal(withHistory.reason, 'issued_at_missing');
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const pinned = sealRow(rowBody(leaf, { policy_hash: policy.policy_hash }), key);
  const withoutHistory = run({
    rows: [pinned],
    policy,
    receipt: missing,
    history: null,
    jwks: { keys: [key.publicJwk] },
    offline: true,
  });
  assert.equal(withoutHistory.exit_code, 1);
  assert.equal(withoutHistory.result, 'invalid');
  assert.equal(withoutHistory.reason, 'issued_at_missing');

  const issuedOnly = signBytes(JSON.stringify({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: leaf,
    tree_size: 1,
    issued_at: '2024-06-01T00:00:00.000Z',
  }), 'chit402-tree-head+jwt', key);
  const issuedPayload = JSON.parse(Buffer.from(issuedOnly.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(issuedPayload.published_at, undefined);
  assert.equal(issuedPayload.iat, undefined);
  const issuedHead = run({
    rows: [row],
    receipt: {
      inclusion: {
        leaf,
        leaf_index: 0,
        proof: [],
        signed_head: { issuer_signature: { jws: issuedOnly } },
      },
    },
    history,
    offline: true,
  });
  assert.equal(issuedHead.exit_code, 0, JSON.stringify(issuedHead));
  assert.equal(issuedHead.result, 'holds');
  assert.equal(issuedHead.reason, null);
});

test('a row key outside its window fails while the receipt key stays valid', () => {
  const receiptKey = syntheticIssuerKey('receipt key stays active');
  const rowKey = syntheticIssuerKey('row key retired');
  const history = {
    entries: [
      historyEntry(receiptKey),
      historyEntry(rowKey, { status: 'retired', not_after: '2024-01-01T00:00:00Z' }),
    ],
  };
  const receipt = holder({ key: receiptKey });
  const leaf = receiptLeafHash(TASK, ROW);
  const retired = run({ rows: [sealRow(rowBody(leaf), rowKey)], receipt, history, offline: true });
  assert.equal(retired.exit_code, 1);
  assert.equal(retired.result, 'invalid');
  assert.equal(retired.reason, 'issued_after_not_after');
  const revokedHistory = {
    entries: [
      historyEntry(receiptKey),
      historyEntry(rowKey, { status: 'revoked', revoked_at: '2024-01-01T00:00:00Z' }),
    ],
  };
  const revoked = run({ rows: [sealRow(rowBody(leaf), rowKey)], receipt, history: revokedHistory, offline: true });
  assert.equal(revoked.exit_code, 1);
  assert.equal(revoked.result, 'invalid');
  assert.equal(revoked.reason, 'kid_revoked_before_issuance');
});

test('an unknown-schema lone surrogate exits 1 before the row is skipped', () => {
  const { history, receipt } = scene();
  const text = '[{"schema":"x402.not_a_row.v9","note":"\\uD800"}]';
  const out = run({ rowsText: text, receipt, history, offline: true });
  assert.equal(out.exit_code, 1);
  assert.equal(out.result, 'invalid');
  assert.equal(out.reason, 'lone_surrogate');
});

test('book signatures fail closed on the byte, the header, the kid, the window, and a missing time', () => {
  const { key, history, receipt, row, leaf } = scene();
  const flipped = holder({ key });
  flipped.book_chain.issuer_signature.jws = flipSignatureByte(flipped.book_chain.issuer_signature.jws);
  const tampered = run({ rows: [row], receipt: flipped, history, offline: true });
  assert.equal(tampered.exit_code, 1);
  assert.equal(tampered.result, 'invalid');
  assert.equal(tampered.reason, 'signature_invalid');

  const header = holder({ key });
  header.book_chain.issuer_signature.jws = headerAlg(header.book_chain.issuer_signature.jws, 'RS256');
  header.book_chain.issuer_signature.alg = 'ES256';
  const headerOut = run({ rows: [row], receipt: header, history, offline: true });
  assert.equal(headerOut.exit_code, 1);
  assert.equal(headerOut.result, 'invalid');
  assert.equal(headerOut.reason, 'signature_invalid');

  const outer = holder({ key });
  outer.book_chain.issuer_signature.alg = 'RS256';
  const outerOut = run({ rows: [row], receipt: outer, history, offline: true });
  assert.equal(outerOut.exit_code, 1);
  assert.equal(outerOut.result, 'invalid');
  assert.equal(outerOut.reason, 'signature_invalid');

  const untrustedKey = syntheticIssuerKey('book outsider');
  const unknown = holder({ key });
  const book = { schema: 'chit402.book_seq.v1', task_id: TASK, row_hash: ROW };
  unknown.book_chain.issuer_signature = {
    alg: 'ES256',
    kid: untrustedKey.kid,
    jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt', untrustedKey),
  };
  const unknownOut = run({ rows: [row], receipt: unknown, history, offline: true });
  assert.equal(unknownOut.exit_code, 1);
  assert.equal(unknownOut.result, 'invalid');
  assert.equal(unknownOut.reason, 'kid_not_in_history');

  const expired = syntheticIssuerKey('book expired');
  const windowed = {
    entries: [
      historyEntry(key),
      historyEntry(expired, { status: 'retired', not_after: '2024-01-01T00:00:00Z' }),
    ],
  };
  const late = holder({ key });
  late.book_chain.issuer_signature = {
    alg: 'ES256',
    kid: expired.kid,
    jws: signBytes(JSON.stringify(book), 'chit402-book-seq+jwt', expired),
  };
  const lateOut = run({ rows: [row], receipt: late, history: windowed, offline: true });
  assert.equal(lateOut.exit_code, 1);
  assert.equal(lateOut.result, 'invalid');
  assert.equal(lateOut.reason, 'issued_after_not_after');

  const timeless = holder({ key });
  delete timeless.issuer_signature;
  delete timeless.inclusion;
  const missingTime = run({ rows: [sealRow(rowBody(leaf), key)], receipt: timeless, history, offline: true });
  assert.equal(missingTime.exit_code, 1);
  assert.equal(missingTime.result, 'invalid');
  assert.equal(missingTime.reason, 'issued_at_missing');

  const present = { ...receipt, book_chain: { row_hash: ROW } };
  const bareBook = run({ rows: [row], receipt: present, history, offline: true });
  assert.equal(bareBook.exit_code, 1);
  assert.equal(bareBook.result, 'invalid');
  assert.equal(bareBook.reason, 'signature_invalid');
  const malformed = { ...receipt, book_chain: { issuer_signature: null, row_hash: ROW } };
  const badShape = run({ rows: [row], receipt: malformed, history, offline: true });
  assert.equal(badShape.exit_code, 1);
  assert.equal(badShape.reason, 'signature_invalid');
});

test('inclusion and attestation failures are not treated as a missing source', () => {
  const { key, history, leaf, row } = scene();
  const headFor = (signer, body) => signBytes(JSON.stringify(body), 'chit402-tree-head+jwt', signer);
  const proof = (jws, extra = {}) => ({
    inclusion: {
      leaf,
      leaf_index: 0,
      proof: [],
      signed_head: { issuer_signature: { jws } },
      ...extra,
    },
  });
  const rs = headFor(key, { root: leaf, tree_size: 1, published_at: '2024-06-01T00:00:00.000Z' });
  const headerOut = run({
    rows: [row],
    receipt: proof(headerAlg(rs, 'RS256')),
    history,
    offline: true,
  });
  assert.equal(headerOut.exit_code, 1);
  assert.equal(headerOut.result, 'invalid');
  assert.equal(headerOut.reason, 'signature_invalid');

  const untrustedKey = syntheticIssuerKey('head outsider');
  const unknown = run({
    rows: [row],
    receipt: proof(headFor(untrustedKey, { root: leaf, tree_size: 1, published_at: '2024-06-01T00:00:00.000Z' })),
    history,
    offline: true,
  });
  assert.equal(unknown.exit_code, 1);
  assert.equal(unknown.result, 'invalid');
  assert.equal(unknown.reason, 'kid_not_in_history');

  const incomplete = {
    inclusion: {
      leaf,
      proof: [],
      signed_head: { issuer_signature: { jws: rs } },
    },
  };
  const missingIndex = run({ rows: [row], receipt: incomplete, history, offline: true });
  assert.equal(missingIndex.exit_code, 0, JSON.stringify(missingIndex));
  assert.equal(missingIndex.result, 'not_checked');
  assert.equal(missingIndex.reason, 'receipt_hash_unavailable');
  const missingProof = {
    inclusion: {
      leaf,
      leaf_index: 0,
      signed_head: { issuer_signature: { jws: rs } },
    },
  };
  const noProof = run({ rows: [row], receipt: missingProof, history, offline: true });
  assert.equal(noProof.exit_code, 1);
  assert.equal(noProof.result, 'invalid');
  assert.equal(noProof.reason, 'identity_row_binding_mismatch');

  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const pinned = sealRow(rowBody(leaf, { policy_hash: policy.policy_hash }), key);
  const jws = signBytes(publicReceiptPayload(publicClaims(leaf)), 'chit402-public-receipt+jwt', key);
  const noHistory = run({
    rows: [pinned],
    policy,
    receipt: { public_attestation: { jws } },
    history: null,
    jwks: { keys: [key.publicJwk] },
    offline: true,
  });
  assert.equal(noHistory.exit_code, 1);
  assert.equal(noHistory.result, 'invalid');
  assert.equal(noHistory.reason, 'kid_not_in_history');

  const emptyAtt = run({ rows: [row], receipt: { public_attestation: {} }, history, offline: true });
  assert.equal(emptyAtt.exit_code, 1);
  assert.equal(emptyAtt.result, 'invalid');
  assert.equal(emptyAtt.reason, 'signature_invalid');
  const textAtt = run({ rows: [row], receipt: { public_attestation: 'pending' }, history, offline: true });
  assert.equal(textAtt.exit_code, 1);
  assert.equal(textAtt.reason, 'signature_invalid');
  const absentAtt = run({ rows: [row], receipt: { public_attestation: null }, history, offline: true });
  assert.equal(absentAtt.exit_code, 0);
  assert.equal(absentAtt.result, 'not_checked');
  assert.equal(absentAtt.reason, 'receipt_hash_unavailable');
});

test('payment signature trust is separate from the row key', () => {
  const { key, history, leaf, row } = scene();
  const untrustedKey = syntheticIssuerKey('payment outsider');
  const unknownReceipt = holder({ key });
  unknownReceipt.issuer_signature = {
    alg: 'ES256',
    kid: untrustedKey.kid,
    jws: signBytes(JSON.stringify(paymentClaims()), 'chit402-receipt+jwt', untrustedKey),
  };
  const unknown = run({ rows: [row], receipt: unknownReceipt, history, offline: true });
  assert.equal(unknown.exit_code, 1);
  assert.equal(unknown.result, 'invalid');
  assert.equal(unknown.reason, 'kid_not_in_history');

  const expired = syntheticIssuerKey('payment expired');
  const windowed = {
    entries: [
      historyEntry(key),
      historyEntry(expired, { status: 'retired', not_after: '2024-01-01T00:00:00Z' }),
    ],
  };
  const lateReceipt = holder({ key });
  lateReceipt.issuer_signature = {
    alg: 'ES256',
    kid: expired.kid,
    jws: signBytes(JSON.stringify(paymentClaims()), 'chit402-receipt+jwt', expired),
  };
  const late = run({ rows: [sealRow(rowBody(leaf), key)], receipt: lateReceipt, history: windowed, offline: true });
  assert.equal(late.exit_code, 1);
  assert.equal(late.result, 'invalid');
  assert.equal(late.reason, 'issued_after_not_after');
});

test('a payer gap and a missing settlement do not hide a signed fails row', () => {
  const { key, history, receipt, leaf } = scene();
  const policy = sealPolicy(policyBody({ trusted_row_kids: [key.kid], require_chain_recompute: false }), key);
  const shell = {
    schema: 'chit402.receipt_shell.v1',
    task_id: TASK,
    public_attestation: {
      jws: signBytes(publicReceiptPayload(publicClaims(leaf)), 'chit402-public-receipt+jwt', key),
    },
  };
  const failed = sealRow(rowBody(leaf, {
    policy_hash: policy.policy_hash,
    verdict: 'fails',
    reason: 'scope_exceeded',
  }), key);
  const gap = run({ rows: [failed], policy, receipt: shell, history, offline: true });
  assert.equal(gap.exit_code, 1);
  assert.equal(gap.result, 'fails');
  assert.equal(gap.reason, 'scope_exceeded');

  const nonce = sealRow(rowBody(leaf, {
    row_id: hexId(7),
    policy_hash: policy.policy_hash,
    verdict: 'fails',
    reason: 'mandate_expired',
    payment_key: { ...rowBody(leaf).payment_key, auth_nonce: `0x${'aa'.repeat(32)}` },
  }), key);
  const uncheckable = run({ rows: [nonce], policy, receipt, history, offline: true });
  assert.equal(uncheckable.exit_code, 1);
  assert.equal(uncheckable.result, 'fails');
  assert.equal(uncheckable.reason, 'mandate_expired');

  const holds = sealRow(rowBody(leaf, { row_id: hexId(8) }), key);
  const retry = sealRow(rowBody(leaf, { row_id: hexId(9), supersedes_row_id: hexId(8) }), key);
  const chain = run({ rows: [holds, retry], receipt: shell, history, offline: true });
  assert.equal(chain.exit_code, 1);
  assert.equal(chain.result, 'invalid');
  assert.equal(chain.reason, 'malformed_row_chain');

  const ordering = sealPolicy(policyBody({
    trusted_row_kids: [key.kid],
    require_chain_recompute: true,
  }), key);
  const observedFail = sealRow(rowBody(leaf, {
    policy_hash: ordering.policy_hash,
    verdict: 'fails',
    reason: 'registration_absent',
    read_position: observedPosition(),
  }), key);
  const clock = run({
    rows: [observedFail],
    policy: ordering,
    receipt,
    history,
    offline: true,
    settlement: {
      block_number: 15,
      block_hash: `0x${'11'.repeat(32)}`,
      tx_index: 1,
      log_index: 2,
      observed_at: '2024-06-01T00:00:00Z',
    },
  });
  assert.equal(clock.exit_code, 1);
  assert.equal(clock.result, 'fails');
  assert.equal(clock.reason, 'registration_absent');

  const eventFail = sealRow(rowBody(leaf, {
    policy_hash: ordering.policy_hash,
    verdict: 'fails',
    reason: 'invalid_provider_signature',
    read_position: evmPosition(20, 1, 4),
  }), key);
  const offline = run({
    rows: [eventFail],
    policy: ordering,
    receipt,
    history,
    offline: true,
  });
  assert.equal(offline.exit_code, 1);
  assert.equal(offline.result, 'fails');
  assert.equal(offline.reason, 'invalid_provider_signature');
});

test('a public shell uses the attestation leaf index when inclusion omits it', () => {
  const { key, history, leaf } = scene();
  const head = signBytes(JSON.stringify({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: leaf,
    tree_size: 1,
    published_at: '2024-06-01T00:00:00.000Z',
  }), 'chit402-tree-head+jwt', key);
  const shell = {
    schema: 'chit402.receipt_shell.v1',
    task_id: TASK,
    public_attestation: {
      jws: signBytes(publicReceiptPayload(publicClaims(leaf)), 'chit402-public-receipt+jwt', key),
    },
    inclusion: {
      leaf_hash: leaf,
      proof: [],
      signed_head: { issuer_signature: { jws: head } },
    },
  };
  assert.equal(Object.prototype.hasOwnProperty.call(shell.inclusion, 'leaf_index'), false);
  const rowsFile = writeTemp('rows.json', []);
  assert.equal(readFileSync(rowsFile, 'utf8'), '[]');
  const empty = run({ rowsText: readFileSync(rowsFile, 'utf8'), receipt: shell, history, offline: true });
  assert.equal(empty.exit_code, 0, JSON.stringify(empty));
  assert.equal(empty.result, 'not_checked');
  assert.equal(empty.reason, null);
  assert.equal(empty.receipt_join, 'recomputed');

  const row = sealRow(rowBody(leaf), key);
  const matched = run({ rows: [row], receipt: shell, history, offline: true });
  assert.equal(matched.exit_code, 0, JSON.stringify(matched));
  assert.equal(matched.result, 'unverified');
  assert.equal(matched.reason, 'payment_key_not_checkable');
  assert.equal(matched.receipt_join, 'recomputed');

  const disagreed = run({
    rowsText: '[]',
    receipt: { ...shell, inclusion: { ...shell.inclusion, leaf_index: 1 } },
    history,
    offline: true,
  });
  assert.equal(disagreed.exit_code, 1);
  assert.equal(disagreed.result, 'invalid');
  assert.equal(disagreed.reason, 'identity_row_binding_mismatch');
});

test('a max_age cap with a missing clock is position_unreadable and does not hide fails', () => {
  const source = { kind: 'erc8004_registry', id: `eip155:8453:0x${'11'.repeat(20)}` };
  const { key, history, receipt, leaf } = scene();
  const settlement = {
    block_number: 15,
    block_hash: `0x${'11'.repeat(32)}`,
    tx_index: 1,
    log_index: 2,
  };
  const aged = (patch, settle) => {
    const policy = sealPolicy(policyBody({
      trusted_row_kids: [key.kid],
      require_chain_recompute: true,
      required_sources: [{ ...source, max_lag_blocks: null, max_age_seconds: 10 }],
    }), key);
    const row = sealRow(rowBody(leaf, { policy_hash: policy.policy_hash, ...patch }), key);
    return run({ rows: [row], policy, receipt, history, offline: true, settlement: settle });
  };
  const missingSettle = aged(
    { read_position: observedPosition() },
    settlement,
  );
  assert.equal(missingSettle.exit_code, 2, JSON.stringify(missingSettle));
  assert.equal(missingSettle.result, 'unverified');
  assert.equal(missingSettle.reason, 'position_unreadable');
  const unreadable = aged(
    { read_position: observedPosition() },
    { ...settlement, observed_at: 'not-a-clock' },
  );
  assert.equal(unreadable.exit_code, 2);
  assert.equal(unreadable.result, 'unverified');
  assert.equal(unreadable.reason, 'position_unreadable');
  const failed = aged(
    {
      verdict: 'fails',
      reason: 'registration_absent',
      read_position: { ...observedPosition(), observed_at: '2024-06-01T00:00:11Z' },
    },
    { ...settlement, observed_at: '2024-06-01T00:00:00Z' },
  );
  assert.equal(failed.exit_code, 1);
  assert.equal(failed.result, 'fails');
  assert.equal(failed.reason, 'registration_absent');
});

test('a book signature with no receipt time exits 1', () => {
  const { key, history, leaf } = scene();
  const timeless = holder({ key });
  delete timeless.issuer_signature;
  delete timeless.inclusion;
  const missingTime = run({ rows: [sealRow(rowBody(leaf), key)], receipt: timeless, history, offline: true });
  assert.equal(missingTime.exit_code, 1);
  assert.equal(missingTime.result, 'invalid');
  assert.equal(missingTime.reason, 'issued_at_missing');
});
