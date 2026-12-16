/**
 * Duplicate names and lone surrogates on the real check path.
 * Throwaway keys. No network. One defect per path.
 *
 * Equivalent mutants, left as they are: N1 is masked by the exit-1 guard
 * in legacy-defects.ts:213, and N2 by the verified-unknown branch at
 * legacy-defects.ts:197. N5 and N6 both end at exit 1 issuer_history_invalid.
 * S3 has no caller that passes the invalid-bytes flag.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syntheticIssuerKey } from './fixtures/slot-typing/synthetic-key.mjs';
import { tempDir } from './tmp-dirs.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const { checkReceiptInput } = await import('../dist/check-input.js');
const { scanJson, strictTextRefuse } = await import('../dist/v13/json-keys.js');
const { jwkThumbprint } = await import('../dist/jws.js');
const { issuerHistoryEntryHash } = await import('../dist/issuer-history.js');
const { TEST_SNAPSHOT } = await import('../dist/internal/test-seam.js');

const key = syntheticIssuerKey();
const receipt = JSON.parse(readFileSync(new URL('./fixtures/slot-typing/v10-synthetic.json', import.meta.url), 'utf8'));
const dir = tempDir('text-refusal-');
const opts = {
  jwks: { keys: [key.publicJwk] },
  trustedKids: [key.kid],
  checkPayer: false,
  fetchImpl: async () => {
    throw new Error('network disabled');
  },
};

function write(name, text) {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

async function checked(target, options = opts) {
  let thrown = null;
  let out;
  try {
    out = await checkReceiptInput(target, options);
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown, null);
  return out;
}

function localText(doc = receipt) {
  const next = structuredClone(doc);
  delete next.verify_url;
  if (next.verification) delete next.verification.jwks_uri;
  return JSON.stringify(next).replaceAll('https://api.chit402.com', 'http://127.0.0.1:9');
}

function claimsOf(doc) {
  const part = doc.issuer_signature.jws.split('.')[1];
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function signPayload(payloadText, headerText) {
  const header = Buffer.from(headerText).toString('base64url');
  const body = Buffer.from(payloadText).toString('base64url');
  const input = `${header}.${body}`;
  const sig = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function withClaims(doc, mutate, headerText) {
  const claims = claimsOf(doc);
  mutate(claims);
  const next = structuredClone(doc);
  const header = headerText || JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid });
  next.issuer_signature = {
    ...next.issuer_signature,
    jws: signPayload(JSON.stringify(claims), header),
    kid: key.kid,
  };
  return next;
}

function nest(depth) {
  let text = '0';
  for (let i = 0; i < depth; i += 1) text = `{"a":${text}}`;
  return text;
}

const basePath = write('base.json', localText());

test('legacy file: nested duplicate is exit 1 and a clean file is not', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  assert.notEqual(clean.verdict.exit_code, 1);
  const dup = localText().replace('"status":"completed"', '"status":"completed","extra":{"k":1,"k":2}');
  const out = await checkReceiptInput(write('nested-dup.json', dup), opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /duplicate member name/);
});

test('legacy JWS header duplicate is exit 1', async () => {
  const doc = JSON.parse(localText());
  const header = `{"alg":"ES256","alg":"ES256","typ":"chit402-receipt+jwt","kid":"${key.kid}"}`;
  const signed = withClaims(doc, () => {}, header);
  const out = await checkReceiptInput(write('header-dup.json', JSON.stringify(signed)), opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /duplicate member name/);
});

test('supplied issuer-history duplicate is exit 1 and is not a bundled fallback', async () => {
  const raw = readFileSync(new URL('../issuer-history.snapshot.json', import.meta.url), 'utf8');
  const dup = raw.replace('{', '{"zz":1,"zz":2,');
  const out = await checkReceiptInput(basePath, { ...opts, issuerHistoryBytes: dup });
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'issuer_history_invalid');
  assert.equal(out.verdict.history.source, null);
});

test('a repeated known issuer-history field is refused like any other duplicate', async () => {
  const raw = readFileSync(new URL('../issuer-history.snapshot.json', import.meta.url), 'utf8');
  const dup = raw.replace('"entries":', '"entries":[],"entries":');
  const out = await checkReceiptInput(basePath, { ...opts, issuerHistoryBytes: dup });
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'issuer_history_invalid');
  assert.equal(out.verdict.history.source, null);
});

test('legacy depth 65 is exit 2 and depth 64 is not that refusal', async () => {
  const deep = await checkReceiptInput(write('depth64.json', nest(64)), opts);
  assert.notEqual(deep.verdict.exit_code, 1);
  assert.doesNotMatch(deep.verdict.message, /could not be scanned/);
  const stopped = await checkReceiptInput(write('depth65.json', nest(65)), opts);
  assert.equal(stopped.verdict.exit_code, 2);
  assert.match(stopped.verdict.message, /could not be scanned/);
});

test('BOM plus a duplicate is exit 1 and BOM plus a clean receipt is unchanged', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  const bomClean = await checkReceiptInput(write('bom-clean.json', `\uFEFF${localText()}`), opts);
  assert.equal(bomClean.verdict.exit_code, clean.verdict.exit_code);
  assert.equal(bomClean.verdict.reason, clean.verdict.reason);
  const bomDup = await checkReceiptInput(write('bom-dup.json', '\uFEFF{"a":1,"a":2}'), opts);
  assert.equal(bomDup.verdict.exit_code, 1);
});

test('a leading UTF-8 BOM is stripped before the duplicate-name refusal', async () => {
  const body = Buffer.from('{"a":1,"a":2}');
  const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]);
  const out = await checkReceiptInput(write('bom-bytes-dup.json', bom), opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'claim_mismatch');
  assert.equal(out.verdict.message, 'A duplicate member name is not accepted.');
});

test('v10 outer requested_model surrogate keeps the exit and prints the label', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  const doc = JSON.parse(localText());
  doc.route_meta.requested_model = 'xfuel/auto\uD800';
  const out = await checkReceiptInput(write('outer-surrogate.json', JSON.stringify(doc)), opts);
  assert.equal(out.verdict.exit_code, clean.verdict.exit_code);
  assert.equal(out.verdict.reason, clean.verdict.reason);
  assert.ok(out.verdict.prints.includes('lone_surrogate_present'));
  assert.ok(out.lines.includes('lone_surrogate_present'));
});

test('signed v10 payload surrogate keeps the exit and prints the label', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  const doc = withClaims(JSON.parse(localText()), (claims) => {
    claims.route.model = 'test-hub/test-model\uD800';
  });
  doc.route.model = 'test-hub/test-model\uD800';
  const out = await checked(write('payload-surrogate.json', JSON.stringify(doc)));
  assert.equal(out.verdict.exit_code, clean.verdict.exit_code);
  assert.equal(out.verdict.reason, clean.verdict.reason);
  assert.ok(out.lines.includes('lone_surrogate_present'));
});

test('signed payload_version 11 with an unsigned tag of 10 and a surrogate is exit 1', async () => {
  const doc = withClaims(JSON.parse(localText()), (claims) => {
    claims.payload_version = 11;
    claims.route.model = 'test-hub/test-model\uD800';
  });
  doc.issuer_signature.payload_version = 10;
  const out = await checkReceiptInput(write('v11-tag.json', JSON.stringify(doc)), opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.message, 'The receipt text is not accepted.');
});

test('missing or non-integer signed version with a surrogate is exit 2', async () => {
  for (const mutate of [
    (claims) => { delete claims.payload_version; },
    (claims) => { claims.payload_version = '10'; },
  ]) {
    const doc = withClaims(JSON.parse(localText()), (claims) => {
      mutate(claims);
      claims.route.model = 'test-hub/test-model\uD800';
    });
    doc.issuer_signature.payload_version = 10;
    const out = await checkReceiptInput(write(`unknown-${Math.random().toString(16).slice(2)}.json`, JSON.stringify(doc)), opts);
    assert.equal(out.verdict.exit_code, 2);
    assert.notEqual(out.verdict.exit_code, 0);
    assert.equal(out.verdict.message, 'The signed receipt version is an unknown form.');
  }
});

test('served response duplicate leaves the receipt exit and prints served: not_checked', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  const out = await checkReceiptInput(basePath, { ...opts, servedResponseText: '{"a":1,"a":2}' });
  assert.equal(out.verdict.exit_code, clean.verdict.exit_code);
  assert.equal(out.verdict.reason, clean.verdict.reason);
  assert.ok(out.lines.some((line) => line === 'served: not_checked'));
  assert.equal(out.lines.some((line) => line.includes('old_receipt')), false);
  const surrogate = await checked(basePath, { ...opts, servedResponseText: '{"note":"\\uD800"}' });
  assert.equal(surrogate.verdict.exit_code, clean.verdict.exit_code);
  assert.equal(surrogate.verdict.reason, clean.verdict.reason);
  assert.ok(surrogate.lines.some((line) => line === 'served: not_checked'));
});

test('v13 duplicate or surrogate is exit 1', async () => {
  const dup = await checkReceiptInput(write('v13-dup.json', '{"v":13,"schema":"chit402.cs2.receipt.v1","v":13}'), opts);
  assert.equal(dup.verdict.exit_code, 1);
  const surrogate = await checkReceiptInput(
    write('v13-surrogate.json', '{"v":13,"schema":"chit402.cs2.receipt.v1","note":"\\uD800"}'),
    opts,
  );
  assert.equal(surrogate.verdict.exit_code, 1);
});

function b64(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return Buffer.from(raw).toString('base64url');
}

function pendingKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const exported = publicKey.export({ format: 'jwk' });
  const jwk = { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y, alg: 'ES256', use: 'sig' };
  jwk.kid = jwkThumbprint(jwk);
  return { privateKey, publicJwk: jwk, kid: jwk.kid };
}

test('pending statement alone is exit 2 and a duplicate or surrogate is exit 1', async () => {
  const signer = pendingKey();
  const body = {
    kid: signer.kid,
    jwk: signer.publicJwk,
    alg: 'ES256',
    not_before: '2020-01-01T00:00:00.000Z',
    not_after: null,
    status: 'active',
    revoked_at: null,
    reason: null,
    custody: 'test custody',
    prev_hash: null,
  };
  const entry = { ...body, entry_hash: issuerHistoryEntryHash(body) };
  const claims = {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    entry_count: 1,
    head_hash: entry.entry_hash,
    version: 1,
    seq: 1,
    narrowing: [],
  };
  const input = `${b64({ alg: 'ES256', typ: 'chit402-issuer-history+jwt', kid: signer.kid })}.${b64(claims)}`;
  const historySig = sign('sha256', Buffer.from(input), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  const history = {
    schema: 'chit402.issuer_history.v1',
    payload_version: 1,
    version: 1,
    seq: 1,
    narrowing: [],
    entries: [entry],
    head_hash: entry.entry_hash,
    issuer_signature: {
      alg: 'ES256',
      typ: 'chit402-issuer-history+jwt',
      payload_version: 1,
      jws: `${input}.${historySig.toString('base64url')}`,
      kid: signer.kid,
      issuer_jwk: signer.publicJwk,
    },
  };
  const payload = {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: {
      chain_id: 84532,
      tx_hash: `0x${'cd'.repeat(32)}`,
      local_log_index: 1,
      amount: '1000000',
      pay_to: `0x${'11'.repeat(20)}`,
    },
    finality: 'pending',
    cs2_leaf_hash: 'ee'.repeat(32),
    hour_start: 1699999200,
    anchor_deadline: 1699999200 + 10800,
    iat: 1699999260,
  };
  const statement = `${b64({ alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: signer.kid })}.${b64(payload)}`;
  const statementSig = sign('sha256', Buffer.from(statement), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  const envelope = {
    schema: payload.schema,
    pending_id: payload.pending_id,
    state: payload.state,
    anchor_deadline: payload.anchor_deadline,
    verify_url: 'https://example.test/receipt/pending',
    jws: `${statement}.${statementSig.toString('base64url')}`,
  };
  const pendingOpts = {
    publicInput: true,
    trustedKids: [signer.kid],
    now: payload.iat,
    fetchImpl: opts.fetchImpl,
    [TEST_SNAPSHOT]: { issuerHistory: { document: history, bytes: JSON.stringify(history) } },
  };
  const alone = await checkReceiptInput(JSON.stringify(envelope), pendingOpts);
  assert.equal(alone.verdict.exit_code, 2);
  assert.equal(alone.verdict.reason, 'pending_anchor');
  const dupText = JSON.stringify(envelope).replace(
    '"state":"pending_anchor"',
    '"state":"pending_anchor","zz":1,"zz":2',
  );
  const dup = await checkReceiptInput(dupText, pendingOpts);
  assert.equal(dup.verdict.exit_code, 1);
  const marked = { ...envelope, verify_url: 'https://example.test/\uD800' };
  const surrogate = await checkReceiptInput(JSON.stringify(marked), pendingOpts);
  assert.equal(surrogate.verdict.exit_code, 1);

  const dupHistory = JSON.stringify(history).replace('{', '{"zz":1,"zz":2,');
  const badHistory = await checkReceiptInput(JSON.stringify(envelope), { ...pendingOpts, issuerHistoryBytes: dupHistory });
  assert.equal(badHistory.verdict.exit_code, 1);
  assert.equal(badHistory.verdict.reason, 'issuer_history_invalid');

  const released = Buffer.from('{"v":13,"schema":"chit402.cs2.receipt.v1","note":"abc"}');
  released.set([0xf0, 0x90, 0x80], released.indexOf('abc'));
  const releasedOut = await checkReceiptInput(JSON.stringify(envelope), {
    ...pendingOpts,
    releasedPath: write('released-trunc.json', released),
  });
  assert.equal(releasedOut.verdict.exit_code, 1);
  assert.equal(releasedOut.verdict.reason, 'pending_statement_invalid');
  assert.equal(releasedOut.verdict.message, 'The released file is not valid UTF-8.');

  const releasedDup = await checkReceiptInput(JSON.stringify(envelope), {
    ...pendingOpts,
    releasedPath: write('released-dup.json', '{"v":13,"schema":"chit402.cs2.receipt.v1","note":1,"note":2}'),
  });
  assert.equal(releasedDup.verdict.exit_code, 1);
  assert.equal(releasedDup.verdict.reason, 'pending_statement_invalid');
  assert.equal(releasedDup.verdict.message, 'The released file has a duplicate field.');

  const releasedSur = await checkReceiptInput(JSON.stringify(envelope), {
    ...pendingOpts,
    releasedPath: write('released-surrogate.json', '{"v":13,"schema":"chit402.cs2.receipt.v1","note":"\\uD800"}'),
  });
  assert.equal(releasedSur.verdict.exit_code, 1);
  assert.equal(releasedSur.verdict.reason, 'pending_statement_invalid');
  assert.equal(releasedSur.verdict.message, 'The released file has a lone surrogate.');

  const releasedBom = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('{"a":1,"a":1}'),
  ]);
  const releasedBomOut = await checkReceiptInput(JSON.stringify(envelope), {
    ...pendingOpts,
    releasedPath: write('released-bom.json', releasedBom),
  });
  assert.equal(releasedBomOut.verdict.exit_code, 1);
  assert.equal(releasedBomOut.verdict.reason, 'pending_statement_invalid');
  assert.equal(releasedBomOut.verdict.message, 'The released file has a duplicate field.');

  const headerBytes = b64({ alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: signer.kid, note: '\uD800' });
  const headerStatement = `${headerBytes}.${b64(payload)}`;
  const headerSig = sign('sha256', Buffer.from(headerStatement), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  const headerEnv = { ...envelope, jws: `${headerStatement}.${headerSig.toString('base64url')}` };
  const headerPending = await checkReceiptInput(JSON.stringify(headerEnv), pendingOpts);
  assert.equal(headerPending.verdict.exit_code, 1);
  assert.equal(headerPending.verdict.reason, 'pending_statement_invalid');
  assert.equal(headerPending.verdict.message, 'The statement header has a lone surrogate.');

  const payloadMarked = { ...payload, note: '\uD800' };
  const payloadStatement = `${b64({ alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: signer.kid })}.${b64(payloadMarked)}`;
  const payloadSig = sign('sha256', Buffer.from(payloadStatement), { key: signer.privateKey, dsaEncoding: 'ieee-p1363' });
  const payloadEnv = { ...envelope, jws: `${payloadStatement}.${payloadSig.toString('base64url')}` };
  const payloadPending = await checkReceiptInput(JSON.stringify(payloadEnv), pendingOpts);
  assert.equal(payloadPending.verdict.exit_code, 1);
  assert.equal(payloadPending.verdict.reason, 'pending_statement_invalid');
  assert.equal(payloadPending.verdict.message, 'The statement payload has a lone surrogate.');

  const releasedDeep = await checkReceiptInput(JSON.stringify(envelope), {
    ...pendingOpts,
    releasedPath: write('released-deep.json', `{"v":13,"schema":"chit402.cs2.receipt.v1","extra":${nest(64)}}`),
  });
  assert.equal(releasedDeep.verdict.exit_code, 1);
  assert.equal(releasedDeep.verdict.reason, 'pending_statement_invalid');
  assert.equal(releasedDeep.verdict.message, 'The released file could not be scanned.');

  const pendingFile = Buffer.from(JSON.stringify(envelope));
  const urlAt = pendingFile.indexOf('example.test');
  assert.ok(urlAt > 0);
  pendingFile[urlAt] = 0xff;
  const pendingBytes = await checkReceiptInput(write('pending-trunc.json', pendingFile), {
    ...pendingOpts,
    publicInput: false,
  });
  assert.equal(pendingBytes.verdict.exit_code, 1);
  assert.equal(pendingBytes.verdict.reason, 'pending_statement_invalid');
  assert.match(pendingBytes.verdict.message, /duplicate field/);
});

test('invalid bytes in an issuer-history file are exit 1 and are not a fallback', () => {
  const raw = readFileSync(new URL('../issuer-history.snapshot.json', import.meta.url));
  const at = raw.indexOf('"status"');
  assert.ok(at > 0);
  const bytes = Buffer.from(raw);
  bytes.set([0xf0, 0x90, 0x80], at);
  const historyPath = write('history-trunc.json', bytes);
  const run = spawnSync(process.execPath, [cli, basePath, '--issuer-history', historyPath, '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CHIT402_HERMETIC: '1',
      BASE_RPC_URL: 'http://127.0.0.1:9,http://127.0.0.1:9',
    },
  });
  assert.equal(run.status, 1, run.stderr);
  const body = JSON.parse(run.stdout);
  assert.equal(body.reason, 'issuer_history_invalid');
  assert.equal(body.exit_code, 1);
  assert.equal(JSON.stringify(body).includes('TypeError'), false);
});

test('invalid bytes: exit 1 outside the legacy label, label on the legacy splits, served file stays not_checked', async () => {
  const v13 = Buffer.from('{"v":13,"schema":"chit402.cs2.receipt.v1","note":"x"}');
  v13[v13.length - 3] = 0xff;
  const outside = await checkReceiptInput(write('v13-bytes.json', v13), opts);
  assert.equal(outside.verdict.exit_code, 1);

  const clean = await checkReceiptInput(basePath, opts);
  const outer = Buffer.from(localText());
  const at = outer.indexOf('xfuel/auto');
  assert.ok(at > 0);
  outer[at] = 0xff;
  const labeled = await checkReceiptInput(write('outer-bytes.json', outer), opts);
  assert.equal(labeled.verdict.exit_code, clean.verdict.exit_code);
  assert.ok(labeled.lines.includes('utf8_replacement_present'));

  const doc = JSON.parse(localText());
  const claims = claimsOf(doc);
  const payload = Buffer.from(JSON.stringify(claims));
  const modelAt = payload.indexOf('test-hub/test-model');
  assert.ok(modelAt > 0);
  payload[modelAt] = 0xff;
  const header = JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid });
  doc.issuer_signature.jws = signPayload(payload, header);
  doc.route.model = JSON.parse(payload.toString('utf8')).route.model;
  const inner = await checkReceiptInput(write('payload-bytes.json', JSON.stringify(doc)), opts);
  assert.equal(inner.verdict.exit_code, clean.verdict.exit_code);
  assert.ok(inner.lines.includes('utf8_replacement_present'));

  const served = write('served-bytes.json', Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d]));
  const cliOpts = {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      CHIT402_HERMETIC: '1',
      BASE_RPC_URL: 'http://127.0.0.1:9,http://127.0.0.1:9',
    },
  };
  const plain = spawnSync(process.execPath, [cli, basePath, '--json'], cliOpts);
  const ran = spawnSync(process.execPath, [cli, basePath, '--served-response', served, '--json'], cliOpts);
  assert.equal(ran.status, plain.status);
  const printed = JSON.parse(ran.stdout);
  assert.ok(printed.prints.includes('served: not_checked'));
  assert.equal(JSON.stringify(printed).includes('old_receipt'), false);
});

test('a bad signature with a lone surrogate stays exit 1', async () => {
  const doc = JSON.parse(localText());
  const claims = claimsOf(doc);
  claims.route.model = `${claims.route.model}\uD800`;
  const header = JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid });
  const parts = doc.issuer_signature.jws.split('.');
  doc.issuer_signature.jws = `${Buffer.from(header).toString('base64url')}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${parts[2]}`;
  doc.route.model = claims.route.model;
  const out = await checkReceiptInput(write('bad-sig-surrogate.json', JSON.stringify(doc)), opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.notEqual(out.verdict.reason, 'unsupported_version');
  assert.doesNotMatch(out.verdict.message, /unknown form/);
});

test('a fractional signed payload_version with a surrogate is exit 2', async () => {
  const doc = withClaims(JSON.parse(localText()), (claims) => {
    claims.payload_version = 10.5;
    claims.route.model = `${claims.route.model}\uD800`;
  });
  doc.route.model = JSON.parse(Buffer.from(doc.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8')).route.model;
  doc.issuer_signature.payload_version = 10;
  const out = await checkReceiptInput(write('fractional.json', JSON.stringify(doc)), opts);
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'unsupported_version');
  assert.equal(out.verdict.message, 'The signed receipt version is an unknown form.');
});

test('a non-integer signed payload_version of 11.5 or 1.5 with a surrogate is exit 2', async () => {
  for (const version of [11.5, 1.5]) {
    const doc = withClaims(JSON.parse(localText()), (claims) => {
      claims.payload_version = version;
      claims.route.model = `${claims.route.model}\uD800`;
    });
    doc.route.model = JSON.parse(Buffer.from(doc.issuer_signature.jws.split('.')[1], 'base64url').toString('utf8')).route.model;
    doc.issuer_signature.payload_version = Math.trunc(version);
    const out = await checked(write(`fractional-${version}.json`, JSON.stringify(doc)));
    assert.equal(out.verdict.exit_code, 2, String(version));
    assert.equal(out.verdict.reason, 'unsupported_version', String(version));
    assert.equal(out.verdict.message, 'The signed receipt version is an unknown form.', String(version));
  }
});

test('depth 65 is an unscannable refusal for a v13 receipt and a pending statement', () => {
  const v13 = `{"v":13,"schema":"chit402.cs2.receipt.v1","extra":${nest(64)}}`;
  const pending = `{"schema":"chit402.cs2.pending.v1","state":"pending_anchor","pending_id":"${'ab'.repeat(16)}","extra":${nest(64)}}`;
  for (const text of [v13, pending]) {
    const scan = scanJson(text);
    assert.equal(scan.duplicate, false);
    assert.equal(scan.loneSurrogate, false);
    assert.equal(scan.unscannable, true);
    assert.equal(strictTextRefuse(scan), true);
    assert.equal(strictTextRefuse({ ...scan, unscannable: false }), false);
  }
});

test('a legacy header surrogate is exit 1', async () => {
  const header = JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid, note: '\uD800' });
  const doc = withClaims(JSON.parse(localText()), () => {}, header);
  const out = await checked(write('header-surrogate.json', JSON.stringify(doc)));
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /not accepted/);
});

test('a duplicate name in the signed payload is exit 1', async () => {
  const doc = JSON.parse(localText());
  const claims = claimsOf(doc);
  const payloadText = JSON.stringify(claims).replace('{', '{"zz":1,"zz":1,');
  const header = JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid });
  doc.issuer_signature.jws = signPayload(payloadText, header);
  const out = await checked(write('payload-dup.json', JSON.stringify(doc)));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'claim_mismatch');
  assert.equal(out.verdict.message, 'A duplicate member name is not accepted.');
});

test('depth 65 in a legacy header or payload is exit 2', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  const header = `{"alg":"ES256","typ":"chit402-receipt+jwt","kid":${JSON.stringify(key.kid)},"extra":${nest(65)}}`;
  const headerDoc = withClaims(JSON.parse(localText()), () => {}, header);
  const headerOut = await checked(write('header-depth.json', JSON.stringify(headerDoc)));
  assert.equal(headerOut.verdict.exit_code, 2);
  assert.equal(headerOut.verdict.reason, 'could_not_check');
  assert.equal(headerOut.verdict.message, 'The receipt could not be scanned.');
  const claims = claimsOf(JSON.parse(localText()));
  const payloadText = JSON.stringify(claims).replace(/}$/, `,"extra":${nest(65)}}`);
  const payloadDoc = JSON.parse(localText());
  payloadDoc.issuer_signature.jws = signPayload(
    payloadText,
    JSON.stringify({ alg: 'ES256', typ: 'chit402-receipt+jwt', kid: key.kid }),
  );
  const payloadOut = await checked(write('payload-depth.json', JSON.stringify(payloadDoc)));
  assert.equal(payloadOut.verdict.exit_code, 2);
  assert.equal(payloadOut.verdict.message, 'The receipt could not be scanned.');
  assert.notEqual(payloadOut.verdict.reason, clean.verdict.reason);
});

test('a lone surrogate in a root key is exit 1', async () => {
  const out = await checkReceiptInput(write('root-key.json', localText().replace('{', '{"\\uD800":1,')), opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /not accepted/);
});

test('a lone surrogate in a parseable v13 field is the text refusal', async () => {
  const line = 'ab'.repeat(1024);
  const contract = `0x${'11'.repeat(20)}`;
  const body = {
    v: 13,
    schema: 'chit402.cs2.receipt.v1',
    line,
    index: 0,
    epoch: 1,
    contract,
    proof: [],
    signedDomain: {
      name: 'Chit',
      version: '1',
      chainId: 84532,
      verifyingContract: `0x${'22'.repeat(20)}`,
    },
  };
  const v13Opts = { checkPayer: false, fetchImpl: opts.fetchImpl };
  const clean = await checked(write('v13-shape.json', JSON.stringify(body)), v13Opts);
  assert.equal(clean.verdict.exit_code, 1);
  assert.equal(clean.verdict.reason, 'sigma_not_core');
  const marked = structuredClone(body);
  marked.signedDomain.name = 'Chit\uD800';
  const out = await checked(write('v13-domain-surrogate.json', JSON.stringify(marked)), v13Opts);
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'bad_receipt');
  assert.equal(out.verdict.message, 'The v13 receipt fields are not the exact type.');
});

test('a truncated UTF-8 prefix is flagged on a legacy receipt and refused on v13', async () => {
  const clean = await checkReceiptInput(basePath, opts);
  const outer = Buffer.from(localText());
  const at = outer.indexOf('xfuel/auto');
  assert.ok(at > 0);
  outer.set([0xf0, 0x90, 0x80], at);
  const labeled = await checkReceiptInput(write('trunc-legacy.json', outer), opts);
  assert.equal(labeled.verdict.exit_code, clean.verdict.exit_code);
  assert.ok(labeled.lines.includes('utf8_replacement_present'));

  const v13 = Buffer.from('{"v":13,"schema":"chit402.cs2.receipt.v1","note":"abc"}');
  v13.set([0xf0, 0x90, 0x80], v13.indexOf('abc'));
  const strict = await checkReceiptInput(write('trunc-v13.json', v13), opts);
  assert.equal(strict.verdict.exit_code, 1);
});

test('JSON null prints a verdict line and exits 1', async () => {
  const out = await checked(write('null.json', 'null'));
  assert.equal(out.report, 'lines');
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'unreadable');
  assert.equal(out.verdict.message, 'The receipt text is not accepted.');
  assert.equal(out.lines[0], 'INVALID');
  assert.equal(JSON.stringify(out).includes('TypeError'), false);
});

test('a bare number, string, or boolean keeps the unsigned-document result', async () => {
  const cases = [
    ['top-number.json', '1'],
    ['top-string.json', '"text"'],
    ['top-true.json', 'true'],
    ['top-false.json', 'false'],
  ];
  for (const [name, text] of cases) {
    const out = await checkReceiptInput(write(name, text), opts);
    assert.equal(out.report, 'lines', name);
    assert.equal(out.verdict.exit_code, 2, name);
    assert.equal(out.verdict.reason, 'signed_receipt_unavailable', name);
    assert.equal(out.verdict.message, 'This document is the public shell. The signed receipt is on the owner view.', name);
    assert.equal(out.lines[0], 'COULD_NOT_CHECK', name);
    assert.equal(JSON.stringify(out).includes('TypeError'), false, name);
  }
});

test('a lone surrogate in a refusal header is exit 1', async () => {
  const claims = {
    schema: 'chit402.refusal.v1',
    payload_version: 1,
    kind: 'refusal',
    refusal_id: 'rfs-abc',
    nonce: 'n'.repeat(32),
    issued_at: '2026-10-03T00:00:00.000Z',
    refusal_code: 'daily_cap_exceeded',
    reason: 'over the cap',
    agent_id: 7,
    book_id: 7,
    task_id: 'blocked-1',
    amount_requested: '2000',
    asset: 'USDC',
    model: 'test-hub/test-model',
    hub: 'test-hub',
    chain_id: 8453,
    anchor: {
      status: 'observed',
      rail: 'base',
      chain_id: 8453,
      block_number: '16',
      block_hash: `0x${'ab'.repeat(32)}`,
      state_root: `0x${'cd'.repeat(32)}`,
      observed_at: '2026-10-03T00:00:00.000Z',
      reason: null,
    },
    book_row: {
      task_id: 'blocked-1',
      seq: 4,
      prev_hash: null,
      row_hash: 'a'.repeat(64),
      event: 'policy_blocked',
    },
    charged: false,
    amount_charged: '0',
  };
  const plainHeader = { alg: 'ES256', typ: 'chit402-refusal+jwt', kid: key.kid };
  const plainJws = signPayload(JSON.stringify(claims), JSON.stringify(plainHeader));
  const doc = {
    ...claims,
    issuer_signature: {
      alg: 'ES256',
      typ: 'chit402-refusal+jwt',
      payload_version: 1,
      jws: plainJws,
      kid: key.kid,
      issuer_jwk: key.publicJwk,
    },
  };
  const plain = await checked(write('refusal.json', JSON.stringify(doc)));
  assert.equal(plain.verdict.exit_code, 2);
  assert.equal(plain.verdict.reason, 'kid_not_in_history');
  const markedHeader = { ...plainHeader, note: '\uD800' };
  const marked = {
    ...doc,
    issuer_signature: {
      ...doc.issuer_signature,
      jws: signPayload(JSON.stringify(claims), JSON.stringify(markedHeader)),
    },
  };
  const out = await checked(write('refusal-header.json', JSON.stringify(marked)));
  assert.equal(out.verdict.exit_code, 1);
  assert.equal(out.verdict.reason, 'signature_invalid');
  assert.equal(out.verdict.message, 'The receipt does not match what the issuer signed.');
});

test('package version is 0.5.1-pre.0', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.version, '0.5.1-pre.0');
});

test('receiptFacts is empty when the verdict refused a duplicate', async () => {
  const loader = write('facts-loader.mjs', `
    import { register } from 'node:module';
    register(new URL('./facts-hook.mjs', import.meta.url).href);
    const { receiptFacts } = await import(${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../../../services/gateway/src/receipt-check.js', import.meta.url))).href)});
    const facts = receiptFacts('{"a":1,"a":2,"issuer_signature":{"kid":"not-a-secret"}}', 'json', {
      exit_code: 1,
      receipt_id: 'r',
      payload_version: 10,
    });
    process.stdout.write(JSON.stringify(facts));
  `);
  write('facts-hook.mjs', `
    const stubs = {
      pino: 'data:text/javascript,' + encodeURIComponent('function pino(){const l={info(){},warn(){},error(){},child(){return l;}};return l;} pino.stdTimeFunctions={isoTime(){return "";}}; export default pino;'),
      dotenv: 'data:text/javascript,' + encodeURIComponent('export function configDotenv(){return {};} export default { configDotenv };'),
      'better-sqlite3': 'data:text/javascript,' + encodeURIComponent('export default function Database(){return {prepare(){return {get(){return null;},all(){return [];},run(){}};},exec(){},pragma(){}}; }'),
    };
    export async function resolve(specifier, context, next) {
      if (Object.prototype.hasOwnProperty.call(stubs, specifier)) {
        return { url: stubs[specifier], shortCircuit: true };
      }
      return next(specifier, context);
    }
  `);
  const ran = spawnSync(process.execPath, [loader], {
    cwd: tempDir('facts-cwd-'),
    encoding: 'utf8',
  });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), {
    receipt_id: null,
    receipt_version: null,
    issuer: null,
    chain: null,
  });
});
