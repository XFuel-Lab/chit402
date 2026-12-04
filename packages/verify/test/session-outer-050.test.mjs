/**
 * 0.5.0 outer possession session. One allowlisted path:
 * top-level session, outer /^[0-9a-f]{64}$/, signed JSON null.
 * B-T0 through B-T12. The session value is a dummy and must not be printed.
 *
 * The saved paid copies (xfuel-ed4da2b1, xfuel-661ca345) are not in the tree.
 * This file does not fetch them. The v10 synthetic receipt has the same
 * signed shape: session null, then an outer 64-hex possession field.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';
import { tempDir } from './tmp-dirs.mjs';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const { verifyReceipt } = await import('../dist/index.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { buildVerifyVerdict, humanVerdictLines } = await import('../dist/verdict.js');
const { stampSessionCoverage } = await import('../dist/session-coverage.js');

const key = syntheticIssuerKey();
const HEX = `d00d5e${'13'.repeat(29)}`;
const ADVISORY = 'session: not covered by signature (unsigned possession field; ignored for this verdict)';
const LABEL = {
  path: 'session',
  outer_kind: 'hex64',
  signed: null,
  label: 'not covered by signature',
};

const receipt = JSON.parse(readFileSync(new URL('./fixtures/slot-typing/v10-synthetic.json', import.meta.url), 'utf8'));

function clone(value) {
  return structuredClone(value);
}

function claimsOf(doc) {
  const part = doc.issuer_signature.jws.split('.')[1];
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function signPayload(payloadText) {
  const header = Buffer.from(JSON.stringify({
    alg: 'ES256',
    typ: 'chit402-receipt+jwt',
    kid: key.kid,
  })).toString('base64url');
  const body = Buffer.from(payloadText).toString('base64url');
  const input = `${header}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function withClaims(doc, mutate) {
  const claims = claimsOf(doc);
  mutate(claims);
  const next = clone(doc);
  next.issuer_signature = {
    ...next.issuer_signature,
    jws: signPayload(JSON.stringify(claims)),
    kid: key.kid,
  };
  return next;
}

function withSession(doc, session = HEX) {
  const next = clone(doc);
  next.session = session;
  return next;
}

const opts = {
  jwks: { keys: [key.publicJwk] },
  trustedKids: [key.kid],
  fetchImpl: async () => {
    throw new Error('network disabled');
  },
};

function asRaw(doc, extra = {}) {
  return { ...opts, ...extra, rawText: JSON.stringify(doc) };
}

function blob(value) {
  return JSON.stringify(value);
}

function assertNoSecret(text, where) {
  assert.equal(text.includes(HEX), false, where);
  assert.equal(text.includes(HEX.slice(0, 6)), false, `${where} prefix`);
}

function setPath(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (const part of parts.slice(0, -1)) cur = cur[part];
  cur[parts[parts.length - 1]] = value;
}

test('B-T0 qualifying outer session keeps the exit and hides the value', async () => {
  assert.equal(HEX.length, 64);
  assert.equal(claimsOf(receipt).session, null);
  assert.equal(Object.prototype.hasOwnProperty.call(receipt, 'session'), false);

  const beforeDoc = clone(receipt);
  const afterDoc = withSession(receipt);
  const before = await verifyReceipt(beforeDoc, asRaw(beforeDoc));
  const after = await verifyReceipt(afterDoc, asRaw(afterDoc));
  assert.equal(after.verdict.exit_code, before.verdict.exit_code);
  assert.equal(after.verdict.exit_code, 2);
  assert.equal(after.verdict.reason, before.verdict.reason);
  assert.deepEqual(after.verdict.checks, before.verdict.checks);
  assert.deepEqual(after.claim_mismatches, before.claim_mismatches);
  assert.deepEqual(after.unsigned_fields, before.unsigned_fields);
  assert.deepEqual(after.not_covered_by_signature, [LABEL]);
  assert.deepEqual(after.verdict.not_covered_by_signature, [LABEL]);
  assert.equal(before.not_covered_by_signature, undefined);
  assertNoSecret(blob(after), 'library');
  assertNoSecret(blob(after.verdict), 'verdict');
  assert.equal(after.errors.join('\n').includes(HEX), false);

  const local = withSession(receipt);
  delete local.verify_url;
  if (local.verification) delete local.verification.jwks_uri;
  const text = JSON.stringify(local).replaceAll('https://api.chit402.com', 'http://127.0.0.1:9');
  const plain = JSON.parse(text);
  delete plain.session;
  const plainText = JSON.stringify(plain);
  const dir = mkdtempSync(join(tmpdir(), 'session-outer-'));
  const paidPath = join(dir, 'paid.json');
  const plainPath = join(dir, 'plain.json');
  writeFileSync(paidPath, text);
  writeFileSync(plainPath, plainText);
  const shared = { ...opts, checkPayer: false };
  const outcome = await checkReceiptInput(paidPath, shared);
  const twin = await checkReceiptInput(plainPath, shared);
  assert.equal(outcome.verdict.exit_code, twin.verdict.exit_code);
  assert.notEqual(outcome.verdict.exit_code, 0);
  assert.equal(outcome.verdict.reason, twin.verdict.reason);
  assert.deepEqual(outcome.verdict.checks, twin.verdict.checks);
  assert.deepEqual(outcome.verdict.not_covered_by_signature, [LABEL]);
  assert.equal(twin.verdict.not_covered_by_signature, undefined);
  assert.ok(outcome.lines.includes(ADVISORY));
  assert.equal(twin.lines.includes(ADVISORY), false);
  assertNoSecret(outcome.lines.join('\n'), 'lines');
  assertNoSecret(blob(outcome.verdict), 'cli-json');
});

test('B-T1 payment, key, and log forges still fail with a qualifying session', async () => {
  const base = withSession(receipt);
  const forges = {
    amount: (doc) => { doc.payment = { ...doc.payment, gross_amount: '1' }; },
    payTo: (doc) => { doc.payment = { ...doc.payment, payTo: `0x${'ab'.repeat(20)}` }; },
    payer: (doc) => { doc.payment = { ...doc.payment, payer: `0x${'cd'.repeat(20)}` }; },
    txRef: (doc) => { doc.payment = { ...doc.payment, ref: `base:0x${'11'.repeat(32)}` }; },
    asset: (doc) => { doc.payment = { ...doc.payment, asset: `0x${'22'.repeat(20)}` }; },
    kid: (doc) => {
      const [h, p, s] = doc.issuer_signature.jws.split('.');
      const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
      header.kid = 'forged-kid';
      const next = Buffer.from(JSON.stringify(header)).toString('base64url');
      doc.issuer_signature = { ...doc.issuer_signature, jws: `${next}.${p}.${s}`, kid: 'forged-kid' };
    },
  };
  for (const [name, forge] of Object.entries(forges)) {
    const doc = clone(base);
    forge(doc);
    const result = await verifyReceipt(doc, asRaw(doc));
    assert.equal(result.verdict.exit_code, 1, name);
    assert.notEqual(result.verdict.reason, null, name);
    assert.ok(!result.claim_mismatches.some((row) => row.field === name && row.outer === HEX), name);
    assertNoSecret(blob(result), name);
  }

  const chain = withClaims(base, (claims) => { claims.chainId = '8453'; });
  chain.chainId = '1';
  chain.session = HEX;
  const chainResult = await verifyReceipt(chain, asRaw(chain));
  assert.equal(chainResult.verdict.exit_code, 1);
  assert.ok(chainResult.claim_mismatches.some((row) => row.field === 'chainId'));
  assert.deepEqual(chainResult.not_covered_by_signature, [LABEL]);

  const logged = clone(base);
  const result = await verifyReceipt(logged, asRaw(logged, {
    head: { root: receipt.tree_head_hash, tree_size: receipt.inclusion.tree_size },
    inclusion: { ...receipt.inclusion, leaf_index: 0 },
  }));
  assert.equal(result.verdict.exit_code, 1);
  assert.deepEqual(result.not_covered_by_signature, [LABEL]);
  assertNoSecret(blob(result), 'log-index');
});

test('B-T2 outer-only names stay unsigned and a changed signed field fails', async () => {
  const doc = withSession(receipt);
  doc.session_note = HEX;
  doc.book_session = HEX;
  const extra = await verifyReceipt(doc, asRaw(doc));
  assert.ok(extra.unsigned_fields.includes('session_note'));
  assert.ok(extra.unsigned_fields.includes('book_session'));
  assert.deepEqual(extra.not_covered_by_signature, [LABEL]);
  assert.equal(extra.verdict.exit_code, 2);
  assertNoSecret(blob(extra), 'outer-only');

  const bare = clone(receipt);
  bare.session_note = HEX;
  const bareResult = await verifyReceipt(bare, opts);
  assert.equal(bareResult.not_covered_by_signature, undefined);
  assert.ok(bareResult.unsigned_fields.includes('session_note'));

  assert.equal(claimsOf(receipt).action, null);
  const changed = withSession(receipt);
  changed.action = HEX;
  const action = await verifyReceipt(changed, asRaw(changed));
  assert.equal(action.verdict.exit_code, 1);
  assert.ok(action.claim_mismatches.some((row) => row.field === 'action'));
  assert.equal(action.not_covered_by_signature.some((row) => row.path === 'action'), false);

  const amount = withSession(receipt);
  amount.payment = { ...amount.payment, gross_amount: '1' };
  const amountResult = await verifyReceipt(amount, asRaw(amount));
  assert.equal(amountResult.verdict.exit_code, 1);
  assert.equal(amountResult.verdict.reason, 'claim_mismatch');
  assert.ok(amountResult.claim_mismatches.some((row) => row.field === 'payment.gross_amount'));
});

test('B-T3 lookalike session keys are not the allowlisted path', async () => {
  const names = ['Session', 'SESSION', 'ｓｅｓｓｉｏｎ', 'session\u200b', 'sess\u0456on', 'session '];
  for (const name of names) {
    const outerOnly = clone(receipt);
    outerOnly[name] = HEX;
    const listed = await verifyReceipt(outerOnly, opts);
    assert.equal(listed.not_covered_by_signature, undefined, name);
    assert.ok(listed.unsigned_fields.includes(name), name);
    assertNoSecret(blob(listed), name);

    const signed = withClaims(receipt, (claims) => { claims[name] = null; });
    signed[name] = HEX;
    const differed = await verifyReceipt(signed, asRaw(signed));
    assert.equal(differed.verdict.exit_code, 1, name);
    assert.ok(differed.claim_mismatches.some((row) => row.field === name), name);
    assert.equal(differed.not_covered_by_signature, undefined, name);
    if (name.toLowerCase() === 'session') {
      assertNoSecret(blob(differed), `${name} signed`);
      assertNoSecret(differed.errors.join('\n'), `${name} errors`);
    }
  }
});

test('B-T4 duplicate session or payment keys fail closed with no label', async () => {
  const honest = withSession(receipt);
  const body = JSON.stringify(honest);
  const sessionDup = body.replace(
    `"session":"${HEX}"`,
    `"session":"${'ab'.repeat(32)}","session":"${HEX}"`,
  );
  assert.notEqual(sessionDup, body);
  const sessionParsed = JSON.parse(sessionDup);
  const sessionResult = await verifyReceipt(sessionParsed, { ...opts, rawText: sessionDup });
  assert.equal(sessionResult.verdict.exit_code, 1);
  assert.equal(sessionResult.not_covered_by_signature, undefined);
  assertNoSecret(blob(sessionResult), 'outer-dup');
  assertNoSecret(sessionResult.errors.join('\n'), 'outer-dup-errors');

  const claims = claimsOf(receipt);
  const payload = JSON.stringify(claims);
  assert.ok(payload.includes('"session":null'));
  const dupPayload = payload.replace('"session":null', '"session":"aa","session":null');
  const signedDup = clone(receipt);
  signedDup.session = HEX;
  signedDup.issuer_signature = {
    ...signedDup.issuer_signature,
    jws: signPayload(dupPayload),
    kid: key.kid,
  };
  const signedResult = await verifyReceipt(signedDup, opts);
  assert.equal(signedResult.verdict.exit_code, 1);
  assert.equal(signedResult.not_covered_by_signature, undefined);
  assertNoSecret(blob(signedResult), 'signed-dup');

  const marker = `"payment":${JSON.stringify(honest.payment)}`;
  assert.ok(body.includes(marker));
  const paymentDup = body.replace(marker, `${marker.slice(0, 10)}${JSON.stringify(honest.payment)},${marker}`);
  assert.notEqual(paymentDup, body);
  const paymentResult = await verifyReceipt(JSON.parse(paymentDup), { ...opts, rawText: paymentDup });
  assert.equal(paymentResult.verdict.exit_code, 1);
  assert.equal(paymentResult.not_covered_by_signature, undefined);
  assertNoSecret(blob(paymentResult), 'payment-dup');
});

test('B-T5 object and array outer session values are claim_mismatch', async () => {
  for (const value of [{ session: HEX }, [HEX]]) {
    const doc = withSession(receipt, value);
    const result = await verifyReceipt(doc, asRaw(doc));
    assert.equal(result.verdict.exit_code, 1);
    assert.equal(result.verdict.reason, 'claim_mismatch');
    assert.ok(result.claim_mismatches.some((row) => row.field === 'session'));
    assert.equal(result.not_covered_by_signature, undefined);
    assertNoSecret(blob(result), 'nested-value');
    assertNoSecret(result.errors.join('\n'), 'nested-errors');
  }
});

test('B-T6 a non-null signed session that differs is claim_mismatch', async () => {
  const asString = withClaims(receipt, (claims) => { claims.session = 'delegation-token'; });
  asString.session = HEX;
  const stringResult = await verifyReceipt(asString, asRaw(asString));
  assert.equal(stringResult.verdict.exit_code, 1);
  assert.ok(stringResult.claim_mismatches.some((row) => row.field === 'session'));
  assert.equal(stringResult.not_covered_by_signature, undefined);
  assertNoSecret(blob(stringResult), 'signed-string');

  const asObject = withClaims(receipt, (claims) => { claims.session = { kind: 'delegation', id: 'abc' }; });
  asObject.session = HEX;
  const objectResult = await verifyReceipt(asObject, asRaw(asObject));
  assert.equal(objectResult.verdict.exit_code, 1);
  assert.ok(objectResult.claim_mismatches.some((row) => row.field === 'session'));
  assert.equal(objectResult.not_covered_by_signature, undefined);
  assertNoSecret(blob(objectResult), 'signed-object');
});

test('B-T7 the allowlisted name at another path is not tolerated', async () => {
  const signed = withClaims(receipt, (claims) => {
    claims.payment = { ...claims.payment, session: null };
    claims.usage_settled = { session: null };
    claims.book_chain = { session: null };
    claims.links = { session: null };
  });
  for (const path of ['payment.session', 'usage_settled.session', 'book_chain.session', 'links.session']) {
    const doc = clone(signed);
    setPath(doc, path, HEX);
    const result = await verifyReceipt(doc, asRaw(doc));
    assert.equal(result.verdict.exit_code, 1, path);
    assert.ok(result.claim_mismatches.some((row) => row.field === path), path);
    assert.equal(result.not_covered_by_signature, undefined, path);
    assertNoSecret(blob(result), path);
  }
});

test('B-T8 a session that is not 64 lowercase hex is claim_mismatch', async () => {
  const cases = {
    uppercase: HEX.toUpperCase(),
    short: HEX.slice(0, 63),
    long: `${HEX}a`,
    prefixed: `0x${HEX}`,
    nonhex: 'z'.repeat(64),
    number: 1,
    empty: '',
  };
  for (const [name, value] of Object.entries(cases)) {
    const doc = withSession(receipt, value);
    const result = await verifyReceipt(doc, asRaw(doc));
    assert.equal(result.verdict.exit_code, 1, name);
    assert.equal(result.verdict.reason, 'claim_mismatch', name);
    assert.ok(result.claim_mismatches.some((row) => row.field === 'session'), name);
    assert.equal(result.not_covered_by_signature, undefined, name);
    assertNoSecret(blob(result), name);
  }
  const agreed = withSession(receipt, null);
  const matched = await verifyReceipt(agreed, opts);
  assert.equal(matched.not_covered_by_signature, undefined);
  assert.equal(matched.claim_mismatches.some((row) => row.field === 'session'), false);
  assert.equal(matched.verdict.exit_code, 2);
});

test('B-T9 the label does not change exit 0, 1, or 2 and can sit beside pq: not_checked', async () => {
  const entry = [LABEL];
  const verified = buildVerifyVerdict({
    version: '0.5.0-pre.0',
    signatureValid: true,
    signatureChecked: true,
    historyChecked: true,
    historyOk: true,
    bindingExpected: true,
    bindingMatches: true,
    payerRequired: true,
    payerOutcome: 'pass',
    payerChecked: true,
    payerValid: true,
    logInclusion: 'pass',
    anchor: 'pass',
  });
  assert.equal(verified.exit_code, 0);
  stampSessionCoverage(verified, entry);
  verified.notes = ['pq: not_checked'];
  assert.equal(verified.exit_code, 0);
  assert.equal(verified.result, 'verified');
  const verifiedLines = humanVerdictLines(verified);
  assert.ok(verifiedLines.includes(ADVISORY));
  assert.ok(verifiedLines.includes('pq: not_checked'));
  assert.equal(verified.checks.signature, 'pass');

  const invalid = buildVerifyVerdict({
    version: '0.5.0-pre.0',
    signatureValid: false,
    signatureChecked: true,
    errors: ['key untrusted'],
    historyChecked: true,
    historyOk: true,
    logInclusion: 'could_not_check',
    anchor: 'could_not_check',
  });
  assert.equal(invalid.exit_code, 1);
  stampSessionCoverage(invalid, entry);
  // Caller-supplied note only. This is not the post-quantum slot contract.
  invalid.notes = ['pq: not_checked'];
  assert.equal(invalid.exit_code, 1);
  assert.ok(humanVerdictLines(invalid).includes(ADVISORY));
  assert.ok(humanVerdictLines(invalid).includes('pq: not_checked'));

  const unchecked = buildVerifyVerdict({
    version: '0.5.0-pre.0',
    signatureValid: true,
    signatureChecked: true,
    historyChecked: true,
    historyOk: true,
    logInclusion: 'could_not_check',
    anchor: 'could_not_check',
    payerRequired: true,
    payerOutcome: 'unchecked',
  });
  const uncheckedExit = unchecked.exit_code;
  assert.equal(uncheckedExit, 2);
  stampSessionCoverage(unchecked, entry);
  // Caller-supplied note only. This is not the post-quantum slot contract.
  unchecked.notes = ['pq: not_checked'];
  assert.equal(unchecked.exit_code, 2);
  assert.ok(humanVerdictLines(unchecked).includes(ADVISORY));
  assert.ok(humanVerdictLines(unchecked).includes('pq: not_checked'));

  const cleanDoc = withSession(receipt);
  const clean = await verifyReceipt(cleanDoc, asRaw(cleanDoc));
  const tamper = withSession(receipt);
  tamper.payment = { ...tamper.payment, gross_amount: '1' };
  const bad = await verifyReceipt(tamper, asRaw(tamper));
  assert.equal(clean.verdict.exit_code, 2);
  assert.equal(bad.verdict.exit_code, 1);
  assert.deepEqual(clean.not_covered_by_signature, [LABEL]);
  assert.deepEqual(bad.not_covered_by_signature, [LABEL]);
  assert.equal(clean.verdict.checks.signature, 'pass');
  assert.notEqual(bad.verdict.exit_code, 0);
});

test('B-T10 the dummy session is absent from JSON, text, and stderr', async () => {
  const doc = withSession(receipt);
  delete doc.verify_url;
  if (doc.verification) delete doc.verification.jwks_uri;
  const text = JSON.stringify(doc).replaceAll('https://api.chit402.com', 'http://127.0.0.1:9');
  const dir = tempDir('session-outer-');
  const path = join(dir, 'receipt.json');
  writeFileSync(path, text);
  const run = spawnSync(process.execPath, [cli, path, '--json'], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.error ?? null, null);
  assert.equal(run.status, 1, run.stderr || run.stdout);
  assertNoSecret(run.stdout || '', 'stdout');
  assertNoSecret(run.stderr || '', 'stderr');
  const body = JSON.parse(run.stdout);
  assert.deepEqual(body.not_covered_by_signature, [LABEL]);
  assert.equal(body.exit_code, 1);

  const human = spawnSync(process.execPath, [cli, path], {
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(human.status, 1, human.stderr || human.stdout);
  assert.match(human.stdout, /not covered by signature/);
  assertNoSecret(human.stdout || '', 'human');
  assertNoSecret(human.stderr || '', 'human-stderr');
});

test('B-T11 public shells and receipts without the pair omit the new key', async () => {
  const files = [
    './fixtures/public/chit-43c98110-prelog-shell.json',
    './fixtures/public/chit-1ebc5616.json',
    './fixtures/public/chit-39af100b.json',
    './fixtures/chit-5d775d12.v7.json',
    './fixtures/issuer-history-050/cli-v11.json',
    './fixtures/slot-typing/v10-synthetic.json',
  ];
  for (const rel of files) {
    const doc = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
    const result = await verifyReceipt(doc, { ...opts, skipIssuerHistory: true });
    assert.equal(result.not_covered_by_signature, undefined, rel);
    assert.equal(blob(result).includes('not_covered_by_signature'), false, rel);
    assert.equal(blob(result).includes(ADVISORY), false, rel);
    if (result.verdict) {
      const lines = humanVerdictLines({
        ...result.verdict,
        message: '',
        next_step: null,
        receipt_id: null,
        display_id: null,
        payload_version: null,
        history: { source: null, head_hash: null, entry_count: null, as_of: null },
        log: null,
        verifier: { name: 'chit402-verify', version: '0.5.0-pre.0' },
      });
      assert.equal(lines.includes(ADVISORY), false, rel);
    }
  }
});

test('B-T12 amount, output, and signature tampers still fail', async () => {
  const amountBare = clone(receipt);
  amountBare.payment = { ...amountBare.payment, gross_amount: '1' };
  const amountCovered = withSession(amountBare);
  const bare = await verifyReceipt(amountBare, opts);
  const covered = await verifyReceipt(amountCovered, opts);
  assert.equal(bare.verdict.exit_code, 1);
  assert.equal(covered.verdict.exit_code, 1);
  assert.equal(covered.verdict.reason, bare.verdict.reason);

  const output = withSession(receipt);
  output.output = { ...output.output, hash: `0x${'ab'.repeat(32)}` };
  const outputResult = await verifyReceipt(output, opts);
  assert.equal(outputResult.verdict.exit_code, 1);
  assert.ok(outputResult.claim_mismatches.some((row) => row.field === 'output.hash' || row.field.startsWith('output.')));

  const flipped = withSession(receipt);
  const parts = flipped.issuer_signature.jws.split('.');
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  flipped.issuer_signature.jws = parts.join('.');
  const sig = await verifyReceipt(flipped, opts);
  assert.equal(sig.verdict.exit_code, 1);
  assert.notEqual(sig.verdict.reason, null);
});

test('a second v10-shaped specimen with signed session null keeps its exit', async () => {
  const v7 = JSON.parse(readFileSync(new URL('./fixtures/chit-5d775d12.v7.json', import.meta.url), 'utf8'));
  if (!v7.issuer_signature?.jws) return;
  const claims = claimsOf(v7);
  if (claims.session !== null) return;
  const beforeDoc = clone(v7);
  const afterDoc = withSession(v7);
  const before = await verifyReceipt(beforeDoc, { fetchImpl: opts.fetchImpl, skipIssuerHistory: true, rawText: JSON.stringify(beforeDoc) });
  const after = await verifyReceipt(afterDoc, { fetchImpl: opts.fetchImpl, skipIssuerHistory: true, rawText: JSON.stringify(afterDoc) });
  assert.equal(after.verdict.exit_code, before.verdict.exit_code);
  assert.equal(after.verdict.reason, before.verdict.reason);
  assert.deepEqual(after.not_covered_by_signature, [LABEL]);
  assertNoSecret(blob(after), 'v7');
});

test('D7 CLI duplicate session keys on a file and on stdin do not take the label', async () => {
  const base = clone(receipt);
  delete base.session;
  delete base.verify_url;
  if (base.verification) delete base.verification.jwks_uri;
  const body = JSON.stringify(base).replaceAll('https://api.chit402.com', 'http://127.0.0.1:9');
  // The last key matches the signed null. Dropping the raw text makes this look clean.
  const text = body.replace('{', `{"session":"${HEX}","session":null,`);
  const parsed = JSON.parse(text);
  assert.equal(parsed.session, null);

  const lib = await verifyReceipt(parsed, { ...opts, rawText: text });
  assert.equal(lib.verdict.exit_code, 1);
  assert.equal(lib.not_covered_by_signature, undefined);
  assertNoSecret(blob(lib), 'lib-dup');

  const dir = mkdtempSync(join(tmpdir(), 'session-dup-'));
  const dupPath = join(dir, 'dup.json');
  writeFileSync(dupPath, text);
  const shared = { ...opts, checkPayer: false };
  const fromFile = await checkReceiptInput(dupPath, shared);
  assert.equal(fromFile.verdict.exit_code, lib.verdict.exit_code);
  assert.equal(fromFile.verdict.reason, 'claim_mismatch');
  assert.equal(fromFile.verdict.not_covered_by_signature, undefined);
  assertNoSecret(blob(fromFile.verdict), 'file-verdict');
  assertNoSecret(fromFile.lines.join('\n'), 'file-lines');

  const cleanPath = join(dir, 'clean.json');
  writeFileSync(cleanPath, JSON.stringify(parsed));
  const clean = await checkReceiptInput(cleanPath, shared);
  assert.notEqual(fromFile.verdict.exit_code, clean.verdict.exit_code);

  const env = {
    ...process.env,
    BASE_RPC_URL: 'http://127.0.0.1:9',
    SOLANA_RPC_URL: 'http://127.0.0.1:9',
  };
  const fileCli = spawnSync(process.execPath, [cli, dupPath, '--json'], {
    encoding: 'utf8',
    timeout: 20000,
    env,
  });
  assert.equal(fileCli.error ?? null, null);
  assert.equal(fileCli.status, 1, fileCli.stderr || fileCli.stdout);
  assert.equal((fileCli.stdout || '').includes('not_covered_by_signature'), false);
  assert.equal((fileCli.stdout || '').includes(ADVISORY), false);
  assertNoSecret(fileCli.stdout || '', 'cli-file');
  assertNoSecret(fileCli.stderr || '', 'cli-file-err');

  const stdinCli = spawnSync(process.execPath, [cli, '-', '--json'], {
    encoding: 'utf8',
    timeout: 20000,
    env,
    input: text,
  });
  assert.equal(stdinCli.error ?? null, null);
  assert.equal(stdinCli.status, fileCli.status, stdinCli.stderr || stdinCli.stdout);
  assert.equal((stdinCli.stdout || '').includes('not_covered_by_signature'), false);
  assert.equal((stdinCli.stdout || '').includes(ADVISORY), false);
  assertNoSecret(stdinCli.stdout || '', 'cli-stdin');
  assertNoSecret(stdinCli.stderr || '', 'cli-stdin-err');
});

test('D4 an unscannable scan keeps the base exit and withholds the label', async () => {
  const plain = clone(receipt);
  const plainBase = await verifyReceipt(plain, opts);
  const deep = `${'{"a":'.repeat(65)}null${'}'.repeat(65)}`;

  async function sameAsBase(head, base, where) {
    assert.equal(head.verdict.exit_code, base.verdict.exit_code, where);
    assert.equal(head.verdict.reason, base.verdict.reason, where);
    assert.equal(head.not_covered_by_signature, undefined, where);
    assert.equal(head.claim_mismatches.some((row) => row.field === 'duplicate_json_key'), false, where);
    assert.equal(head.errors.join('\n').includes('duplicate_json_key'), false, where);
    assertNoSecret(blob(head), where);
  }

  // (a) plain receipt, nesting 65.
  await sameAsBase(
    await verifyReceipt(plain, { ...opts, rawText: deep }),
    plainBase,
    'plain-nest',
  );
  // (b) plain receipt, a second leading BOM.
  await sameAsBase(
    await verifyReceipt(plain, { ...opts, rawText: `\uFEFF\uFEFF${JSON.stringify(plain)}` }),
    plainBase,
    'plain-bom2',
  );
  // (c) outer session, nesting 65. Base is the receipt with no tolerance.
  const session = withSession(receipt);
  await sameAsBase(
    await verifyReceipt(session, { ...opts, rawText: deep }),
    await verifyReceipt(session, opts),
    'session-nest',
  );
});

test('one leading BOM is stripped and does not change the exit', async () => {
  const plain = clone(receipt);
  const bare = await verifyReceipt(plain, asRaw(plain));
  const bom = await verifyReceipt(plain, { ...opts, rawText: `\uFEFF${JSON.stringify(plain)}` });
  assert.equal(bom.verdict.exit_code, bare.verdict.exit_code);
  assert.equal(bom.verdict.exit_code, 2);
  assert.equal(bom.verdict.reason, bare.verdict.reason);
  assert.equal(bom.not_covered_by_signature, undefined);
  assert.equal(bom.claim_mismatches.some((row) => row.field === 'duplicate_json_key' || row.field === 'session'), false);

  const doc = withSession(receipt);
  const labeled = await verifyReceipt(doc, asRaw(doc));
  const labeledBom = await verifyReceipt(doc, { ...opts, rawText: `\uFEFF${JSON.stringify(doc)}` });
  assert.equal(labeledBom.verdict.exit_code, labeled.verdict.exit_code);
  assert.deepEqual(labeledBom.not_covered_by_signature, [LABEL]);
  assertNoSecret(blob(labeledBom), 'bom-label');
});

test('a library object with no rawText does not take the session label', async () => {
  const doc = withSession(receipt);
  const closed = await verifyReceipt(doc, opts);
  const open = await verifyReceipt(doc, asRaw(doc));
  assert.equal(closed.not_covered_by_signature, undefined);
  assert.equal(closed.verdict.exit_code, 1);
  assert.equal(closed.verdict.reason, 'claim_mismatch');
  assert.ok(closed.claim_mismatches.some((row) => row.field === 'session'));
  assert.deepEqual(open.not_covered_by_signature, [LABEL]);
  assert.equal(open.verdict.exit_code, 2);
  assertNoSecret(blob(closed), 'no-raw');
  assertNoSecret(closed.errors.join('\n'), 'no-raw-errors');
});
