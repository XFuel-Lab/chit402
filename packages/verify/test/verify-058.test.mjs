/**
 * 0.5.8: nested signed keys on an outer copy, and the sidecar-reported lane.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';
import { tempDir } from './tmp-dirs.mjs';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(pkgDir, 'dist', 'cli.js');
const { verifyReceipt, diffOuterClaims, verdictFromVerification, legacyReceiptFingerprint } = await import('../dist/index.js');
const { TEST_SNAPSHOT, parseLegacyAllowlistForTest } = await import('../dist/internal/test-seam.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { sidecarDigestHex, signedClaimsAreSidecar, sidecarSaltBytes, checkSidecarDigests, SIDECAR_REQUEST_DOMAIN, SIDECAR_RESPONSE_DOMAIN } = await import('../dist/sidecar-receipt.js');
const { verdictCopy, VERDICT_DOC_ANCHORS } = await import('../dist/verdict.js');

const key = syntheticIssuerKey();
const trustedKids = [key.kid];

function b64(value) {
  return Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
}

function signClaims(claims) {
  const input = `${b64({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid })}.${b64(claims)}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function claimsOf(receipt) {
  const part = receipt.issuer_signature.jws.split('.')[1];
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function deletePath(doc, pathName) {
  const parts = pathName.split('.');
  let cursor = doc;
  for (let i = 0; i < parts.length - 1; i++) cursor = cursor[parts[i]];
  delete cursor[parts[parts.length - 1]];
}

const REQUEST_SALT = '11'.repeat(32);
const RESPONSE_SALT = '22'.repeat(32);
const REQUEST_BYTES = Buffer.from('{"model":"example/model"}', 'utf8');
const RESPONSE_BYTES = Buffer.from('{"ok":true}', 'utf8');

function sidecarReceipt({ nullTokens = false } = {}) {
  const requestDigest = sidecarDigestHex(SIDECAR_REQUEST_DOMAIN, Buffer.from(REQUEST_SALT, 'hex'), REQUEST_BYTES);
  const responseDigest = sidecarDigestHex(SIDECAR_RESPONSE_DOMAIN, Buffer.from(RESPONSE_SALT, 'hex'), RESPONSE_BYTES);
  const usageReported = {
    prompt_tokens: nullTokens ? null : 3,
    completion_tokens: nullTokens ? null : 5,
    total_tokens: nullTokens ? null : 8,
    source: 'upstream_reported',
  };
  const reported = {
    schema: 'chit402.sidecar_call.v1',
    sidecar_id: 'sc_1',
    call_id: 'call_1',
    attempt_index: 0,
    upstream_origin: 'https://example.test',
    path: '/v1/chat/completions',
    request_digest: requestDigest,
    request_digest_salted: true,
    requested_model: 'example/model',
    response_model_reported: 'example/model',
    stream: false,
    response_bytes_digest: responseDigest,
    response_bytes_len: RESPONSE_BYTES.length,
    response_digest_salted: true,
    terminal: 'done',
    http_status: 200,
    finish_reason: 'stop',
    usage_reported: usageReported,
    cost_reported: null,
    upstream_gen_id: null,
    started_at: '2026-12-20T11:07:00Z',
    finished_at: '2026-12-20T11:07:01Z',
    content_encoding: null,
    attested_by: 'book_holder_report',
    agent_id: 7,
  };
  const usage = {
    prompt_tokens: usageReported.prompt_tokens,
    completion_tokens: usageReported.completion_tokens,
    total_tokens: usageReported.total_tokens,
    source: 'book_holder_report',
  };
  const claims = {
    task_id: 'sidecar-0123456789abcdef0123456789abcdef',
    iss: 'chit402',
    iat: 1797764820,
    payload_version: 10,
    kind: 'sidecar',
    source: 'sidecar',
    evidence: 'sidecar_reported',
    verify_url: null,
    usage,
    reported,
    verification: { status: 'unverified', reason: 'sidecar_reported' },
    tree_head_hash: null,
    tolerance: { base: 300, solana: 150 },
    issuer_history: {
      hash: '27d4be2f840d48c3838007dab7e13de3a8d5a5a19e272978f45b7a3690a08f39',
      version: 1,
      seq: 1,
    },
    payment: {
      rail: 'reported',
      ref: 'sidecar:7:sc_1:call_1:0',
      collected: false,
      gross_amount: '0',
      net_amount: '0',
      fee_amount: '0',
      asset: 'USD',
    },
  };
  return {
    ...claims,
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signClaims(claims),
      issuer_jwk: key.publicJwk,
      payload_version: 10,
    },
  };
}

const sidecarOpts = {
  trustedKids,
  skipIssuerHistory: true,
  offline: true,
  jwks: { keys: [key.publicJwk] },
};

test('a signed sidecar receipt is sidecar_reported, exit 2, never verified', async () => {
  const receipt = sidecarReceipt();
  const result = await verifyReceipt(receipt, sidecarOpts);
  assert.equal(result.issuer_signature.valid, true);
  assert.equal(result.claim_mismatches.length, 0);
  assert.notEqual(result.overall, 'verified');
  assert.equal(result.overall, 'partial');
  assert.equal(result.verdict.exit_code, 2);
  assert.equal(result.verdict.result, 'could_not_check');
  assert.equal(result.verdict.reason, 'sidecar_reported');
  const payerOff = await verifyReceipt(receipt, { ...sidecarOpts, checkPayer: false });
  assert.equal(payerOff.issuer_signature.valid, true);
  assert.equal(payerOff.overall, 'partial');
  assert.notEqual(payerOff.overall, 'verified');
  assert.notEqual(result.verdict.result, 'verified');
  assert.notEqual(result.verdict.result, 'verified_public');

  const dir = tempDir('sidecar-058-');
  const file = path.join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(receipt));
  const checked = await checkReceiptInput(file, {
    trustedKids,
    offline: true,
    checkPayer: false,
  });
  assert.equal(checked.verdict.exit_code, 2);
  assert.equal(checked.verdict.reason, 'sidecar_reported');
  assert.match(checked.verdict.message, /sidecar-reported call, not a payment/);
  assert.match(checked.verdict.message, /Nothing was collected/);
  assert.equal(checked.lines[0], 'COULD_NOT_CHECK');
  assert.equal(checked.lines.some((line) => line === 'VERIFIED' || line === 'VERIFIED_PUBLIC'), false);
  assert.equal(checked.lines.some((line) => /sidecar-reported call, not a payment/.test(line)), true);
});

test('offline sidecar check stays local and reported', async () => {
  const receipt = sidecarReceipt();
  const dir = tempDir('sidecar-058-');
  const file = path.join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(receipt));
  const checked = await checkReceiptInput(file, {
    trustedKids,
    offline: true,
    checkPayer: true,
  });
  assert.equal(checked.verdict.exit_code, 2);
  assert.equal(checked.verdict.reason, 'sidecar_reported');
  assert.notEqual(checked.verdict.result, 'verified');
  assert.notEqual(checked.verdict.result, 'verified_public');
  assert.equal(checked.lines.some((line) => /Try the check again/.test(line)), false);
});

test('deleting sidecar usage keys is claim_mismatch exit 1', async () => {
  for (const nullTokens of [false, true]) {
    for (const keyName of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
      const reported = sidecarReceipt({ nullTokens });
      deletePath(reported, `reported.usage_reported.${keyName}`);
      const reportedResult = await verifyReceipt(reported, sidecarOpts);
      assert.equal(reportedResult.verdict.exit_code, 1, `reported ${keyName} null=${nullTokens}`);
      assert.equal(reportedResult.verdict.reason, 'claim_mismatch');
      assert.ok(reportedResult.claim_mismatches.some((row) => row.field === `reported.usage_reported.${keyName}`));

      const usage = sidecarReceipt({ nullTokens });
      deletePath(usage, `usage.${keyName}`);
      const usageResult = await verifyReceipt(usage, sidecarOpts);
      assert.equal(usageResult.verdict.exit_code, 1, `usage ${keyName} null=${nullTokens}`);
      assert.equal(usageResult.verdict.reason, 'claim_mismatch');
      assert.ok(usageResult.claim_mismatches.some((row) => row.field === `usage.${keyName}`));
    }
  }
});

test('local sidecar digests match or exit 1, and nothing is fetched', async () => {
  const receipt = sidecarReceipt();
  const dir = tempDir('sidecar-digest-');
  const requestFile = path.join(dir, 'request.bin');
  const responseFile = path.join(dir, 'response.bin');
  writeFileSync(requestFile, REQUEST_BYTES);
  writeFileSync(responseFile, RESPONSE_BYTES);

  const matched = await verifyReceipt(receipt, {
    ...sidecarOpts,
    sidecarDigests: {
      requestBytes: REQUEST_BYTES,
      requestSalt: REQUEST_SALT,
      responseBytes: RESPONSE_BYTES,
      responseSalt: RESPONSE_SALT,
    },
  });
  assert.equal(matched.verdict.reason, 'sidecar_reported');
  assert.equal(matched.verdict.exit_code, 2);
  assert.deepEqual(matched.sidecar_digests, { request: 'match', response: 'match' });
  const matchedCheck = checkSidecarDigests(claimsOf(receipt), {
    requestBytes: REQUEST_BYTES,
    requestSalt: REQUEST_SALT,
    responseBytes: RESPONSE_BYTES,
    responseSalt: RESPONSE_SALT,
  });
  assert.equal(matchedCheck.mismatch, false);
  assert.equal(matchedCheck.incomplete, false);
  assert.deepEqual(matched.verdict.sidecar_digests, { request: 'match', response: 'match' });

  const receiptFile = path.join(dir, 'receipt.json');
  writeFileSync(receiptFile, JSON.stringify(receipt));
  const checkedMatch = await checkReceiptInput(receiptFile, {
    trustedKids,
    offline: true,
    checkPayer: false,
    sidecarRequestBytes: REQUEST_BYTES,
    sidecarRequestSalt: REQUEST_SALT,
    sidecarResponseBytes: RESPONSE_BYTES,
    sidecarResponseSalt: RESPONSE_SALT,
  });
  assert.equal(checkedMatch.verdict.exit_code, 2);
  assert.equal(checkedMatch.verdict.reason, 'sidecar_reported');
  assert.deepEqual(checkedMatch.verdict.sidecar_digests, { request: 'match', response: 'match' });
  assert.equal(checkedMatch.lines.some((line) => line === 'Request digest: match.'), true);
  assert.equal(checkedMatch.lines.some((line) => line === 'Response digest: match.'), true);

  const bad = await verifyReceipt(receipt, {
    ...sidecarOpts,
    sidecarDigests: {
      requestBytes: Buffer.from('tampered'),
      requestSalt: REQUEST_SALT,
      responseBytes: RESPONSE_BYTES,
      responseSalt: RESPONSE_SALT,
    },
  });
  assert.equal(bad.verdict.exit_code, 1);
  assert.equal(bad.verdict.result, 'invalid');
  assert.equal(bad.verdict.reason, 'sidecar_digest_mismatch');
  assert.equal(bad.overall, 'failed');
  assert.equal(bad.errors.includes('sidecar_digest_mismatch'), true);
  assert.equal(bad.sidecar_digests.request, 'mismatch');

  const badResponse = await verifyReceipt(receipt, {
    ...sidecarOpts,
    sidecarDigests: {
      requestBytes: REQUEST_BYTES,
      requestSalt: REQUEST_SALT,
      responseBytes: Buffer.from('tampered-response'),
      responseSalt: RESPONSE_SALT,
    },
  });
  assert.equal(badResponse.verdict.exit_code, 1);
  assert.equal(badResponse.verdict.reason, 'sidecar_digest_mismatch');
  assert.equal(badResponse.sidecar_digests.response, 'mismatch');

  const checkedBad = await checkReceiptInput(receiptFile, {
    trustedKids,
    offline: true,
    checkPayer: false,
    sidecarRequestBytes: Buffer.from('tampered'),
    sidecarRequestSalt: REQUEST_SALT,
    sidecarResponseBytes: RESPONSE_BYTES,
    sidecarResponseSalt: RESPONSE_SALT,
  });
  assert.equal(checkedBad.verdict.exit_code, 1);
  assert.equal(checkedBad.verdict.result, 'invalid');
  assert.equal(checkedBad.verdict.reason, 'sidecar_digest_mismatch');
  assert.match(checkedBad.verdict.message, /does not match the signed digest/);

  const expected = createHash('sha256')
    .update(Buffer.from('chit402.sidecar.request.v1', 'utf8'))
    .update(Buffer.from([0x00]))
    .update(Buffer.from(REQUEST_SALT, 'hex'))
    .update(REQUEST_BYTES)
    .digest('hex');
  assert.equal(claimsOf(receipt).reported.request_digest, expected);
  const expectedResponse = createHash('sha256')
    .update(Buffer.from('chit402.sidecar.response.v1', 'utf8'))
    .update(Buffer.from([0x00]))
    .update(Buffer.from(RESPONSE_SALT, 'hex'))
    .update(RESPONSE_BYTES)
    .digest('hex');
  assert.equal(claimsOf(receipt).reported.response_bytes_digest, expectedResponse);
  assert.equal(SIDECAR_REQUEST_DOMAIN, 'chit402.sidecar.request.v1');
  assert.equal(SIDECAR_RESPONSE_DOMAIN, 'chit402.sidecar.response.v1');

  const requestOnly = await verifyReceipt(receipt, {
    ...sidecarOpts,
    sidecarDigests: {
      requestBytes: REQUEST_BYTES,
      requestSalt: REQUEST_SALT,
    },
  });
  assert.equal(requestOnly.verdict.reason, 'sidecar_reported');
  assert.deepEqual(requestOnly.sidecar_digests, { request: 'match', response: null });

  const cliMatch = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', requestFile, '--request-salt', REQUEST_SALT,
    '--response-file', responseFile, '--response-salt', RESPONSE_SALT,
  ], { encoding: 'utf8' });
  // Production pin does not trust the synthetic kid. The flags must still parse,
  // and a local file check must not try the network.
  assert.equal(cliMatch.status, 1);
  assert.equal(JSON.parse(cliMatch.stdout).reason, 'key untrusted');

  const unpaired = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json', '--request-file', requestFile,
  ], { encoding: 'utf8' });
  assert.equal(unpaired.status, 1);
  assert.equal(JSON.parse(unpaired.stdout).reason, 'sidecar_digest_mismatch');
});

test('a sidecar receipt with a verify_url stays local and reported', async () => {
  const receipt = sidecarReceipt();
  const claims = claimsOf(receipt);
  const verifyUrl = 'https://api.chit402.com/receipt/sidecar-0123456789abcdef0123456789abcdef';
  claims.verify_url = verifyUrl;
  receipt.verify_url = verifyUrl;
  receipt.issuer_signature.jws = signClaims(claims);
  const dir = tempDir('sidecar-url-');
  const file = path.join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(receipt));
  const urls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    throw new Error('network disabled');
  };
  let checked;
  try {
    checked = await checkReceiptInput(file, {
      trustedKids,
      offline: false,
      checkPayer: false,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(urls.some((url) => url.includes('/inclusion') || url.includes('/receipt/')), false);
  assert.equal(checked.verdict.exit_code, 2);
  assert.equal(checked.verdict.reason, 'sidecar_reported');
  const checkSrc = readFileSync(path.join(pkgDir, 'src/check-input.ts'), 'utf8');
  assert.match(checkSrc, /const logHostOk = !sidecarReceipt && typeof receipt\.verify_url === 'string'/);
});

test('deleting a nested key on a holder receipt is claim_mismatch at each depth', async () => {
  const house = JSON.parse(readFileSync(path.join(pkgDir, 'test/fixtures/public/chit-39af100b.json'), 'utf8'));
  const before = await verifyReceipt(house, { skipIssuerHistory: true, offline: true });
  assert.equal(before.claim_mismatches.length, 0);
  const paths = [
    'payment.gross_amount',
    'payment.accounting.kind',
    'payment.accounting.internal_breakdown.route_margin_amount',
    'route.model',
    'output.hash',
    'caller_binding.payer_wallet',
    'fulfillment.intent.job_kind',
    'fulfillment.authorization.payer_wallet',
    'fulfillment.output_commitment.hash',
    'tolerance.base',
  ];
  const claims = claimsOf(house);
  for (const pathName of paths) {
    const parts = pathName.split('.');
    let signed = claims;
    for (const part of parts) signed = signed?.[part];
    assert.notEqual(signed, undefined, pathName);
    const tampered = clone(house);
    deletePath(tampered, pathName);
    const result = await verifyReceipt(tampered, { skipIssuerHistory: true, offline: true });
    assert.equal(result.verdict.exit_code, 1, pathName);
    assert.equal(result.verdict.reason, 'claim_mismatch', pathName);
    assert.ok(result.claim_mismatches.some((row) => row.field === pathName), pathName);
  }
  // A receipt that does not carry the nested object at all keeps the old skip.
  const noRoute = clone(house);
  delete noRoute.route;
  const skipped = diffOuterClaims(noRoute, claims);
  assert.equal(skipped.some((row) => row.field === 'route' || row.field.startsWith('route.')), false);
});

test('an unverified signature does not turn a digest mismatch into a digest failure', async () => {
  const receipt = sidecarReceipt();
  const unverified = { offline: true, skipIssuerHistory: true };
  const before = await verifyReceipt(receipt, unverified);
  const result = await verifyReceipt(receipt, {
    ...unverified,
    sidecarDigests: {
      requestBytes: Buffer.from('tampered'),
      requestSalt: REQUEST_SALT,
      responseBytes: RESPONSE_BYTES,
      responseSalt: RESPONSE_SALT,
    },
  });
  assert.notEqual(result.issuer_signature.valid, true);
  assert.equal(result.verdict.exit_code, 1);
  assert.equal(result.verdict.reason, 'key untrusted');
  assert.equal(result.verdict.exit_code, before.verdict.exit_code);
  assert.equal(result.verdict.reason, before.verdict.reason);
  assert.equal((result.errors || []).includes('sidecar_digest_mismatch'), false);
  assert.equal(result.sidecar_digests == null || (result.sidecar_digests.request == null && result.sidecar_digests.response == null), true);
});

test('an earlier sidecar failure stays ahead of a digest mismatch', async () => {
  const receipt = sidecarReceipt();
  deletePath(receipt, 'usage.prompt_tokens');
  const result = await verifyReceipt(receipt, {
    ...sidecarOpts,
    sidecarDigests: {
      requestBytes: Buffer.from('tampered'),
      requestSalt: REQUEST_SALT,
      responseBytes: RESPONSE_BYTES,
      responseSalt: RESPONSE_SALT,
    },
  });
  assert.equal(result.verdict.exit_code, 1);
  assert.equal(result.verdict.reason, 'claim_mismatch');
  assert.notEqual(result.verdict.reason, 'sidecar_digest_mismatch');

  const inclusionReceipt = sidecarReceipt();
  const badInclusion = { proof: ['00'.repeat(32)], leaf_index: 0, tree_size: 1 };
  const inclusionOnly = await verifyReceipt(inclusionReceipt, { ...sidecarOpts, inclusion: badInclusion });
  assert.equal(inclusionOnly.verdict.exit_code, 1);
  assert.notEqual(inclusionOnly.verdict.reason, 'sidecar_digest_mismatch');
  const inclusionAndDigest = await verifyReceipt(inclusionReceipt, {
    ...sidecarOpts,
    inclusion: badInclusion,
    sidecarDigests: {
      requestBytes: Buffer.from('tampered'),
      requestSalt: REQUEST_SALT,
      responseBytes: RESPONSE_BYTES,
      responseSalt: RESPONSE_SALT,
    },
  });
  assert.equal(inclusionAndDigest.verdict.exit_code, 1);
  assert.equal(inclusionAndDigest.verdict.reason, inclusionOnly.verdict.reason);
  assert.notEqual(inclusionAndDigest.verdict.reason, 'sidecar_digest_mismatch');
  assert.equal(inclusionAndDigest.errors.includes('sidecar_digest_mismatch'), true);
});

test('an outer sidecar label does not fail a v11 receipt', async () => {
  const receipt = sidecarReceipt();
  const claims = claimsOf(receipt);
  delete claims.payload_version;
  delete claims.kind;
  delete claims.source;
  delete claims.evidence;
  delete claims.reported;
  delete claims.usage;
  delete claims.verification;
  claims.v = 11;
  claims.issuer_root = { kid: key.kid };
  const v11 = {
    ...receipt,
    ...claims,
    v: 11,
    source: 'sidecar',
    kind: 'sidecar',
    evidence: 'sidecar_reported',
    issuer_signature: {
      ...receipt.issuer_signature,
      payload_version: 11,
      jws: signClaims(claims),
    },
  };
  delete v11.payload_version;
  const result = await verifyReceipt(v11, sidecarOpts);
  assert.equal(result.issuer_signature.valid, true);
  assert.equal((result.errors || []).includes('sidecar_v11_unsupported'), false);
});

test('a sidecar receipt is refused on the issuer-root v11 path', async () => {
  const receipt = sidecarReceipt();
  const claims = claimsOf(receipt);
  delete claims.payload_version;
  claims.v = 11;
  claims.issuer_root = { kid: key.kid };
  const v11 = {
    ...receipt,
    ...claims,
    v: 11,
    issuer_signature: {
      ...receipt.issuer_signature,
      payload_version: 11,
      jws: signClaims(claims),
    },
  };
  delete v11.payload_version;
  const result = await verifyReceipt(v11, sidecarOpts);
  assert.equal(result.verdict.exit_code, 1);
  assert.equal(result.overall, 'failed');
  assert.equal(result.errors.includes('sidecar_v11_unsupported'), true);
  assert.equal(result.errors.some((err) => err !== 'sidecar_v11_unsupported'), true);
  assert.notEqual(result.verdict.result, 'verified');
  assert.notEqual(result.verdict.result, 'verified_public');
  assert.notEqual(result.verdict.reason, 'sidecar_reported');
});

test('sidecar recognition uses each signed signal, and verdict copy names the lane', () => {
  assert.equal(signedClaimsAreSidecar({ source: 'sidecar' }), true);
  assert.equal(signedClaimsAreSidecar({ kind: 'sidecar' }), true);
  assert.equal(signedClaimsAreSidecar({ evidence: 'sidecar_reported' }), true);
  assert.equal(signedClaimsAreSidecar({ verification: { status: 'unverified', reason: 'sidecar_reported' } }), true);
  assert.equal(signedClaimsAreSidecar({ source: 'gateway', kind: 'chat' }), false);
  assert.equal(signedClaimsAreSidecar(null), false);
  assert.equal(signedClaimsAreSidecar(undefined), false);
  const copy = verdictCopy('sidecar_reported', 'could_not_check');
  assert.match(copy.message, /sidecar-reported call, not a payment/);
  assert.match(copy.message, /Nothing was collected/);
  const mismatch = verdictCopy('sidecar_digest_mismatch', 'invalid');
  assert.match(mismatch.message, /does not match the signed digest/);
  assert.equal(VERDICT_DOC_ANCHORS.includes('sidecar_reported'), true);
  assert.equal(VERDICT_DOC_ANCHORS.includes('sidecar_digest_mismatch'), true);

  const receipt = sidecarReceipt();
  const claims = claimsOf(receipt);
  const mapped = verdictFromVerification({
    errors: ['sidecar_digest_mismatch'],
    issuer_signature: { valid: true, checked: true, key_trusted: true, payload: claims },
    issuer_history: { checked: true, ok: true, reason: null, document: {} },
    binding: { expected: null, matches: true },
    claim_mismatches: [],
    payer: { checked: true, valid: true, outcome: 'pass' },
    sidecar_digests: { request: 'mismatch', response: null },
  }, { version: '0.5.8', payerRequired: false, logInclusion: 'pass', anchor: 'pass' });
  assert.equal(mapped.exit_code, 1);
  assert.equal(mapped.reason, 'sidecar_digest_mismatch');

  const arrayPayload = verdictFromVerification({
    errors: [],
    issuer_signature: { valid: true, checked: true, key_trusted: true, payload: ['sidecar'] },
    issuer_history: { checked: true, ok: true, reason: null, document: {} },
    binding: { expected: null, matches: true },
    claim_mismatches: [],
    payer: { checked: true, valid: true, outcome: 'pass' },
  }, { version: '0.5.8', payerRequired: false, logInclusion: 'pass', anchor: 'pass' });
  assert.notEqual(arrayPayload.reason, 'sidecar_reported');
});

test('a top-level signed key omitted from the outer receipt is still not a copy', async () => {
  const house = JSON.parse(readFileSync(path.join(pkgDir, 'test/fixtures/public/chit-39af100b.json'), 'utf8'));
  const claims = claimsOf(house);
  const omitted = clone(house);
  const top = Object.keys(claims).find((key) => (
    Object.prototype.hasOwnProperty.call(omitted, key)
    && key !== 'issuer_signature'
    && claims[key] !== null
    && typeof claims[key] !== 'object'
  ));
  assert.equal(typeof top, 'string');
  delete omitted[top];
  const mismatches = diffOuterClaims(omitted, claims);
  assert.equal(mismatches.some((row) => row.field === top), false);
});

test('deleting the whole sidecar usage or reported object is claim_mismatch', async () => {
  for (const keyName of ['usage', 'reported', 'evidence', 'source', 'verification']) {
    const receipt = sidecarReceipt();
    delete receipt[keyName];
    const result = await verifyReceipt(receipt, sidecarOpts);
    assert.equal(result.verdict.exit_code, 1, keyName);
    assert.equal(result.verdict.reason, 'claim_mismatch', keyName);
    assert.ok(result.claim_mismatches.some((row) => row.field === keyName), keyName);
  }
});

test('verdictFromVerification never returns VERIFIED for a sidecar receipt', () => {
  const receipt = sidecarReceipt();
  const claims = claimsOf(receipt);
  const mapped = verdictFromVerification({
    errors: [],
    issuer_signature: { valid: true, checked: true, key_trusted: true, payload: claims },
    issuer_history: { checked: true, ok: true, reason: null, document: {} },
    binding: { expected: null, matches: true },
    claim_mismatches: [],
    payer: { checked: true, valid: true, outcome: 'pass' },
  }, { version: '0.5.8', payerRequired: true, logInclusion: 'pass', anchor: 'pass' });
  assert.equal(mapped.exit_code, 2);
  assert.equal(mapped.result, 'could_not_check');
  assert.equal(mapped.reason, 'sidecar_reported');
  assert.notEqual(mapped.result, 'verified');
  assert.notEqual(mapped.result, 'verified_public');
});

test('a version 5 copy may omit output.hash even when payment is present', () => {
  const claims = {
    payload_version: 5,
    payment: { rail: 'usdc', gross_amount: '2000' },
    route: { model: 'example/model' },
    output: { hash: '0xabc' },
  };
  const outer = {
    payload_version: 5,
    payment: { rail: 'usdc', gross_amount: '2000' },
    route: { model: 'example/model' },
    output: { kind: 'committed' },
  };
  assert.deepEqual(diffOuterClaims(outer, claims), []);
});

test('stripping payment, route and output.hash from a modern receipt fails', async () => {
  const house = JSON.parse(readFileSync(path.join(pkgDir, 'test/fixtures/public/chit-39af100b.json'), 'utf8'));
  const tampered = clone(house);
  delete tampered.payment;
  delete tampered.route;
  tampered.output = { kind: 'committed' };
  const result = await verifyReceipt(tampered, { skipIssuerHistory: true, offline: true });
  assert.equal(result.verdict.exit_code, 1);
  assert.equal(result.verdict.reason, 'claim_mismatch');
  assert.ok(result.claim_mismatches.some((row) => row.field === 'output.hash'));
});

test('a modern receipt with its outer output.hash stripped exits 1', async () => {
  const house = JSON.parse(readFileSync(path.join(pkgDir, 'test/fixtures/public/chit-39af100b.json'), 'utf8'));
  const tampered = clone(house);
  delete tampered.output.hash;
  const result = await verifyReceipt(tampered, { skipIssuerHistory: true, offline: true });
  assert.equal(result.verdict.exit_code, 1);
  assert.equal(result.verdict.reason, 'claim_mismatch');
  assert.ok(result.claim_mismatches.some((row) => row.field === 'output.hash'));
});

test('a version 10 issuance copy may omit the signed output.hash', async () => {
  const claims = {
    task_id: 'chit-v10-redacted-output',
    iss: 'chit402',
    iat: 1797764820,
    payload_version: 10,
    output: { hash: '0x' + 'ab'.repeat(32) },
    tree_head_hash: null,
    tolerance: { base: 300, solana: 150 },
    payment: {
      rail: 'usdc',
      ref: `base:0x${'11'.repeat(32)}`,
      gross_amount: '2000',
      settled_amount: '2000',
    },
    route: { model: 'example/model', provider: 'example-hub' },
  };
  const receipt = {
    task_id: claims.task_id,
    output: { kind: 'sha256_of_output' },
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signClaims(claims),
      payload_version: 10,
    },
  };
  assert.equal(Object.prototype.hasOwnProperty.call(receipt.output, 'hash'), false);
  assert.deepEqual(diffOuterClaims(receipt, claims), []);
  const result = await verifyReceipt(receipt, sidecarOpts);
  assert.equal(result.issuer_signature.valid, true);
  assert.equal(result.claim_mismatches.length, 0);
  assert.notEqual(result.verdict.reason, 'claim_mismatch');
  assert.notEqual(result.verdict.exit_code, 1);

  const withPayment = {
    ...receipt,
    payment: claims.payment,
    route: claims.route,
  };
  assert.deepEqual(diffOuterClaims(withPayment, claims), []);
});

test('an unversioned legacy receipt may omit the signed output.hash', async () => {
  const claims = {
    task_id: 'xfuel-unversioned-output',
    iss: 'chit402',
    iat: 1,
    payment: {
      rail: 'usdc',
      ref: `base:0x${'11'.repeat(32)}`,
      gross_amount: '2000',
      net_amount: '1900',
    },
    output: { hash: '0x' + 'cd'.repeat(32) },
    caller_binding: { payer_wallet: `0x${'11'.repeat(20)}` },
  };
  const receipt = {
    task_id: claims.task_id,
    payment: claims.payment,
    output: { kind: 'committed' },
    caller_binding: claims.caller_binding,
    issuer_signature: {
      alg: 'ES256',
      kid: key.kid,
      jws: signClaims(claims),
      payload_version: 5,
    },
  };
  assert.equal(Object.prototype.hasOwnProperty.call(claims, 'payload_version'), false);
  assert.deepEqual(diffOuterClaims(receipt, claims), []);
  const fp = legacyReceiptFingerprint(receipt);
  const list = parseLegacyAllowlistForTest(JSON.stringify({
    schema: 'chit402.legacy_allowlist.v1',
    status: 'final',
    note: '',
    entries: [fp],
  }), { unpinnedForTest: true });
  const result = await verifyReceipt(receipt, {
    ...sidecarOpts,
    [TEST_SNAPSHOT]: { legacyAllowlist: list },
  });
  assert.equal(result.version_source, 'inferred');
  assert.equal(result.claim_mismatches.length, 0);
  assert.notEqual(result.verdict.reason, 'claim_mismatch');
  assert.notEqual(result.errors?.[0], 'legacy_form_not_allowlisted');
  assert.notEqual(result.verdict.exit_code, 1);
});

test('signed claims with no output.hash do not require one on the outer copy', () => {
  const claims = {
    payload_version: 9,
    output: { hash: null },
  };
  const outer = { output: { kind: 'committed' } };
  assert.deepEqual(diffOuterClaims(outer, claims), []);
});

test('an empty-string output.hash on a v8 receipt fails', () => {
  const claims = {
    payload_version: 8,
    output: { hash: '0x' + 'ab'.repeat(32) },
  };
  const outer = {
    payload_version: 8,
    output: { hash: '' },
  };
  const mismatches = diffOuterClaims(outer, claims);
  assert.equal(mismatches.some((row) => row.field === 'output.hash'), true);
});

test('a string payload_version does not take the output.hash exemption', () => {
  const claims = {
    payload_version: '8',
    output: { hash: '0x' + 'ab'.repeat(32) },
  };
  const outer = {
    payload_version: '8',
    output: { kind: 'committed' },
  };
  const mismatches = diffOuterClaims(outer, claims);
  assert.equal(mismatches.some((row) => row.field === 'output.hash'), true);
});

test('sidecar salt and digest inputs fail closed', async () => {
  assert.equal(sidecarSaltBytes(REQUEST_SALT)?.length, 32);
  assert.equal(sidecarSaltBytes('11'.repeat(31)), null);
  assert.equal(sidecarSaltBytes('zz'.repeat(32)), null);
  assert.equal(sidecarSaltBytes('11'.repeat(32) + 'aa'), null);
  assert.equal(sidecarSaltBytes('11'.repeat(32) + 'zz'), null);
  assert.equal(Buffer.from('11'.repeat(32) + 'zz', 'hex').length, 32);
  const receipt = sidecarReceipt();
  const claims = claimsOf(receipt);
  const missingSalt = checkSidecarDigests(claims, {
    requestBytes: REQUEST_BYTES,
    requestSalt: 'not-hex',
  });
  assert.equal(missingSalt.mismatch, true);
  assert.equal(missingSalt.incomplete, true);
  assert.equal(missingSalt.report.request, 'mismatch');
  const missingBytes = checkSidecarDigests(claims, {
    requestSalt: REQUEST_SALT,
  });
  assert.equal(missingBytes.mismatch, true);
  const missingExpected = checkSidecarDigests({ ...claims, reported: { ...claims.reported, request_digest: 'nope' } }, {
    requestBytes: REQUEST_BYTES,
    requestSalt: REQUEST_SALT,
  });
  assert.equal(missingExpected.mismatch, true);
  const missingResponse = checkSidecarDigests(claims, {
    responseBytes: RESPONSE_BYTES,
    responseSalt: 'not-hex',
  });
  assert.equal(missingResponse.mismatch, true);
  assert.equal(missingResponse.incomplete, true);
  assert.equal(missingResponse.report.response, 'mismatch');
  const missingResponseBytes = checkSidecarDigests(claims, {
    responseSalt: RESPONSE_SALT,
  });
  assert.equal(missingResponseBytes.mismatch, true);
  assert.equal(missingResponseBytes.report.response, 'mismatch');
  const missingResponseExpected = checkSidecarDigests({ ...claims, reported: { ...claims.reported, response_bytes_digest: 'nope' } }, {
    responseBytes: RESPONSE_BYTES,
    responseSalt: RESPONSE_SALT,
  });
  assert.equal(missingResponseExpected.mismatch, true);
  const uncheckedClaims = checkSidecarDigests(null, {
    requestBytes: REQUEST_BYTES,
    requestSalt: REQUEST_SALT,
  });
  assert.equal(uncheckedClaims.mismatch, true);
  const idle = checkSidecarDigests(claims, {
    requestSalt: '',
    responseSalt: '',
  });
  assert.equal(idle.mismatch, false);

  const dir = tempDir('sidecar-file-');
  const receiptFile = path.join(dir, 'receipt.json');
  const requestFile = path.join(dir, 'request.bin');
  writeFileSync(receiptFile, JSON.stringify(receipt));
  writeFileSync(requestFile, REQUEST_BYTES);
  const shortSalt = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', requestFile, '--request-salt', '11'.repeat(31),
  ], { encoding: 'utf8' });
  assert.equal(shortSalt.status, 1);
  assert.match(shortSalt.stderr + shortSalt.stdout, /64 hex/);

  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--request-file <file>/);
  assert.match(help.stdout, /--response-file <file>/);
  assert.match(help.stdout, /32-byte salt as 64 hex characters, used with --request-file/);
  assert.match(help.stdout, /32-byte salt as 64 hex characters, used with --response-file/);

  const missingPath = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json', '--request-file',
  ], { encoding: 'utf8' });
  assert.equal(missingPath.status, 1);
  assert.match(missingPath.stderr + missingPath.stdout, /--request-file needs a file/);

  const missingResponseFile = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--response-file', path.join(dir, 'missing-response.bin'), '--response-salt', RESPONSE_SALT,
  ], { encoding: 'utf8' });
  assert.equal(missingResponseFile.status, 1);
  assert.equal(JSON.parse(missingResponseFile.stdout).reason, 'sidecar_digest_mismatch');
  assert.match(JSON.parse(missingResponseFile.stdout).message, /response file could not be read/);

  const responseFile = path.join(dir, 'response.bin');
  const responseLink = path.join(dir, 'response.link');
  writeFileSync(responseFile, RESPONSE_BYTES);
  symlinkSync(responseFile, responseLink);
  const linkedResponse = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--response-file', responseLink, '--response-salt', RESPONSE_SALT,
  ], { encoding: 'utf8' });
  assert.equal(linkedResponse.status, 1);
  assert.equal(JSON.parse(linkedResponse.stdout).reason, 'sidecar_digest_mismatch');
  const followedResponse = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--response-file', responseFile, '--response-salt', RESPONSE_SALT,
  ], { encoding: 'utf8' });
  assert.equal(JSON.parse(followedResponse.stdout).reason, 'key untrusted');

  const link = path.join(dir, 'request.link');
  symlinkSync(requestFile, link);
  const linked = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', link, '--request-salt', REQUEST_SALT,
  ], { encoding: 'utf8' });
  assert.equal(linked.status, 1);
  assert.equal(JSON.parse(linked.stdout).reason, 'sidecar_digest_mismatch');
  assert.equal(JSON.parse(linked.stdout).message, 'sidecar digest input must be a regular file');
  const followed = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', requestFile, '--request-salt', REQUEST_SALT,
  ], { encoding: 'utf8' });
  assert.equal(followed.status, 1);
  assert.equal(JSON.parse(followed.stdout).reason, 'key untrusted');
  assert.notEqual(JSON.parse(linked.stdout).reason, JSON.parse(followed.stdout).reason);

  const folder = path.join(dir, 'request-dir');
  mkdirSync(folder);
  const directory = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', folder, '--request-salt', REQUEST_SALT,
  ], { encoding: 'utf8' });
  assert.equal(directory.status, 1);
  assert.equal(JSON.parse(directory.stdout).reason, 'sidecar_digest_mismatch');

  const huge = path.join(dir, 'request.huge');
  writeFileSync(huge, Buffer.alloc(8 * 1024 * 1024 + 1));
  const oversized = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', huge, '--request-salt', REQUEST_SALT,
  ], { encoding: 'utf8' });
  assert.equal(oversized.status, 1);
  assert.equal(JSON.parse(oversized.stdout).reason, 'sidecar_digest_mismatch');
  assert.equal(JSON.parse(oversized.stdout).message, 'sidecar digest input is too large');

  const sparse = path.join(dir, 'request.sparse');
  const fd = openSync(sparse, 'w');
  ftruncateSync(fd, 8 * 1024 * 1024 + 1);
  closeSync(fd);
  const sparseStat = statSync(sparse);
  assert.equal(sparseStat.size, 8 * 1024 * 1024 + 1);
  // blocks is unset on some platforms, including Windows. The size cap
  // below still runs on every OS.
  if (typeof sparseStat.blocks === 'number') {
    assert.equal(sparseStat.blocks * 512 < sparseStat.size, true);
  }
  const sparseRun = spawnSync(process.execPath, [
    cli, receiptFile, '--offline', '--json',
    '--request-file', sparse, '--request-salt', REQUEST_SALT,
  ], { encoding: 'utf8' });
  assert.equal(sparseRun.status, 1);
  assert.equal(JSON.parse(sparseRun.stdout).reason, 'sidecar_digest_mismatch');
  assert.equal(JSON.parse(sparseRun.stdout).message, 'sidecar digest input is too large');
});

test('a could_not_check receipt that is not a sidecar report still asks for a retry', async () => {
  const house = JSON.parse(readFileSync(path.join(pkgDir, 'test/fixtures/public/chit-39af100b.json'), 'utf8'));
  const dir = tempDir('sidecar-retry-');
  const file = path.join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(house));
  const checked = await checkReceiptInput(file, { offline: true, checkPayer: false });
  assert.equal(checked.verdict.result, 'could_not_check');
  assert.notEqual(checked.verdict.reason, 'sidecar_reported');
  assert.equal(checked.lines.some((line) => /re-run|Try the check again/.test(line)), true);
});

test('published receipts that omit a signed null or a legacy output hash stay unmatched', async () => {
  const fixtures = [
    'test/fixtures/public/chit-1ebc5616.json',
    'test/fixtures/public/foreign-x402-muy1hh8y.json',
    'test/fixtures/public/chit-39af100b.json',
    'test/fixtures/slot-typing/v5-xfuel-c5a3860d.json',
    'test/fixtures/chit-4d6e8331.json',
  ];
  for (const rel of fixtures) {
    const receipt = JSON.parse(readFileSync(path.join(pkgDir, rel), 'utf8'));
    const claims = claimsOf(receipt);
    const mismatches = diffOuterClaims(receipt, claims);
    assert.deepEqual(mismatches, [], rel);
  }
});
