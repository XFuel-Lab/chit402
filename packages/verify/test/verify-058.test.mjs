/**
 * 0.5.8: nested signed keys on an outer copy, and the sidecar-reported lane.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';
import { tempDir } from './tmp-dirs.mjs';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(pkgDir, 'dist', 'cli.js');
const { verifyReceipt, diffOuterClaims } = await import('../dist/index.js');
const { checkReceiptInput } = await import('../dist/check-input.js');
const { sidecarDigestHex, signedClaimsAreSidecar, SIDECAR_REQUEST_DOMAIN, SIDECAR_RESPONSE_DOMAIN } = await import('../dist/sidecar-receipt.js');
const { verdictCopy } = await import('../dist/verdict.js');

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
  assert.equal(checkedBad.verdict.reason, 'sidecar_digest_mismatch');

  const expected = createHash('sha256')
    .update(Buffer.from('chit402.sidecar.request.v1', 'utf8'))
    .update(Buffer.from([0x00]))
    .update(Buffer.from(REQUEST_SALT, 'hex'))
    .update(REQUEST_BYTES)
    .digest('hex');
  assert.equal(claimsOf(receipt).reported.request_digest, expected);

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
  const copy = verdictCopy('sidecar_reported', 'could_not_check');
  assert.match(copy.message, /sidecar-reported call, not a payment/);
  assert.match(copy.message, /Nothing was collected/);
  const mismatch = verdictCopy('sidecar_digest_mismatch', 'invalid');
  assert.match(mismatch.message, /does not match the signed digest/);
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
