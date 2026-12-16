/**
 * Served record on a pending statement. Throwaway keys and loopback RPC only.
 * The digest below is computed in this file. It does not import the gateway.
 */
import { createHash, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReceiptInput } from '../dist/check-input.js';
import { chainBody, houseBindingId, verifyPendingDocument } from '../dist/pending-statement.js';
import { openPairRpc, pairAuthority, pairFacts, releasedText } from './pending-v13-scene.mjs';

spawnSync('ip', ['addr', 'add', '127.0.0.2/8', 'dev', 'lo'], { stdio: 'ignore' });

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const FIX = fileURLToPath(new URL('../../../services/gateway/test/fixtures/served-record/', import.meta.url));
const SALT = Buffer.alloc(32, 7);
const OTHER = Buffer.alloc(32, 8);

function b64(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function wellFormed(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return false;
      i += 1;
    } else if (code >= 0xDC00 && code <= 0xDFFF) return false;
  }
  return true;
}

function rfcValue(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') {
    if (!Number.isFinite(value)) return null;
    if (Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (type === 'string') {
    if (!wellFormed(value)) return null;
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const parts = [];
    for (const item of value) {
      const child = item === undefined ? 'null' : rfcValue(item);
      if (typeof child !== 'string') return null;
      parts.push(child);
    }
    return `[${parts.join(',')}]`;
  }
  if (type === 'object') {
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts = [];
    for (const key of keys) {
      if (value[key] === undefined) continue;
      if (!wellFormed(key)) return null;
      const child = rfcValue(value[key]);
      if (typeof child !== 'string') return null;
      parts.push(`${JSON.stringify(key)}:${child}`);
    }
    return `{${parts.join(',')}}`;
  }
  return null;
}

function independentDigest(salt, bindingId, canonical) {
  const id = Buffer.from(bindingId, 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64BE(BigInt(canonical.length));
  return createHash('sha256')
    .update(Buffer.from('chit402-served/v1', 'ascii'))
    .update(Buffer.from([0]))
    .update(salt)
    .update(Buffer.from([id.length]))
    .update(id)
    .update(len)
    .update(canonical)
    .digest('hex');
}

function streamContent() {
  const text = readFileSync(join(FIX, 'stream-plain.txt'), 'utf8');
  let content = '';
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const row = JSON.parse(line);
    if (typeof row.delta?.content === 'string') content += row.delta.content;
  }
  return content;
}

function canonicalBody(model, content) {
  const text = rfcValue({
    profile: 'openai-chat-v1',
    model_served: model,
    choices: [{ index: 0, content, tool_calls: null, finish_reason: 'stop' }],
  });
  assert.equal(typeof text, 'string');
  return Buffer.from(text, 'utf8');
}

function bindingOf(facts) {
  return `84532:${facts.tx.slice(2).toLowerCase()}`;
}

function chatResponse(model, content) {
  return JSON.stringify({
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  });
}

function signStatement(payload) {
  const facts = pairFacts();
  const header = { alg: 'ES256', typ: 'chit402-pending-anchor+jwt', kid: facts.signer.kid };
  const input = `${b64(header)}.${b64(payload)}`;
  const signature = sign('sha256', Buffer.from(input), { key: facts.signer.privateKey, dsaEncoding: 'ieee-p1363' });
  return {
    schema: payload.schema,
    pending_id: payload.pending_id,
    state: payload.state,
    anchor_deadline: payload.anchor_deadline,
    verify_url: `https://example.test/receipt/${payload.pending_id}`,
    jws: `${input}.${signature.toString('base64url')}`,
  };
}

function payload(over = {}) {
  const facts = pairFacts();
  const { payment: paymentOver, ...rest } = over;
  return {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: {
      chain_id: 84532,
      tx_hash: facts.tx,
      local_log_index: 1,
      amount: facts.amount,
      pay_to: facts.payTo,
      ...(paymentOver || {}),
    },
    finality: 'pending',
    cs2_leaf_hash: facts.leaf,
    hour_start: facts.hour,
    anchor_deadline: facts.deadline,
    iat: facts.hour + 60,
    ...rest,
  };
}

function served(digest, servedAt = pairFacts().hour) {
  return {
    form: 'chit402-served-body-v1',
    digest,
    served_at: servedAt,
    route: 'theta/qwen3',
  };
}

function jwsHash(jws) {
  return createHash('sha256').update(Buffer.from(jws, 'utf8')).digest('hex');
}

async function run(doc, extra = {}) {
  const text = typeof doc === 'string' ? doc : JSON.stringify(doc);
  return checkReceiptInput(text, {
    publicInput: true,
    now: pairFacts().hour + 60,
    ...pairAuthority(),
    ...extra,
  });
}

function hasLine(out, line) {
  return out.lines.includes(line);
}

test('an independent digest matches the committed canonical vector and the verifier', async () => {
  const expected = readFileSync(join(FIX, 'rfc8785-section3.txt'));
  const parsed = JSON.parse(expected.toString('utf8'));
  assert.equal(rfcValue(parsed), expected.toString('utf8'));
  const content = streamContent();
  assert.equal(content, 'hello world');
  const body = canonicalBody('theta/qwen3', content);
  assert.equal(body.includes(Buffer.from('hello world')), true);
  const digest = independentDigest(SALT, bindingOf(pairFacts()), body);
  const env = signStatement(payload({ served: served(digest) }));
  const out = await run(env, { servedResponseText: chatResponse('theta/qwen3', content), servedSalt: SALT.toString('hex') });
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'pending_anchor');
  assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), true);
  assert.equal(hasLine(out, 'received: not_signed'), true);
  assert.equal(out.lines.some((line) => line.includes('guaranteed') || line === 'VALID' || line === 'PROVEN'), false);
});

test('a statement without a served record keeps the pending exit and prints no served line', async () => {
  const out = await run(signStatement(payload()));
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'pending_anchor');
  assert.equal(out.lines.some((line) => line.startsWith('served:')), false);
  assert.equal(out.lines.some((line) => line.startsWith('received:')), false);
});

test('a wrong salt keeps the statement exit and says the bytes do not match', async () => {
  const content = streamContent();
  const digest = independentDigest(SALT, bindingOf(pairFacts()), canonicalBody('theta/qwen3', content));
  const env = signStatement(payload({ served: served(digest) }));
  const out = await run(env, { servedResponseText: chatResponse('theta/qwen3', content), servedSalt: OTHER.toString('hex') });
  assert.equal(out.verdict.exit_code, 2);
  assert.equal(out.verdict.reason, 'pending_anchor');
  assert.equal(hasLine(out, 'served: does not match what you supplied'), true);
  assert.notEqual(out.verdict.exit_code, 1);
});

test('a served record without a salt or response is not checked and the exit stays', async () => {
  const env = signStatement(payload({ served: served('ab'.repeat(32)) }));
  const saltOnly = await run(env, { servedSalt: SALT.toString('hex') });
  assert.equal(saltOnly.verdict.exit_code, 2);
  assert.equal(hasLine(saltOnly, 'served: not_checked (missing_response)'), true);
  const responseOnly = await run(env, { servedResponseText: chatResponse('theta/qwen3', 'hello world') });
  assert.equal(responseOnly.verdict.exit_code, 2);
  assert.equal(hasLine(responseOnly, 'served: not_checked (missing_salt)'), true);
  const neither = await run(env);
  assert.equal(neither.verdict.exit_code, 2);
  assert.equal(hasLine(neither, 'served: not_checked (missing_salt)'), true);
  assert.equal(hasLine(neither, 'received: not_signed'), true);
});

test('an unknown response form is exit 2 and a salt that is not 64 hex is exit 2', async () => {
  const env = signStatement(payload());
  const form = await run(env, { servedResponseText: readFileSync(join(FIX, 'stream-plain.txt'), 'utf8') });
  assert.equal(form.verdict.exit_code, 2);
  assert.equal(form.verdict.reason, 'could_not_check');
  assert.match(form.verdict.message, /not a known form/);
  const salt = await run(env, { servedSalt: 'zz' });
  assert.equal(salt.verdict.exit_code, 2);
  assert.match(salt.verdict.message, /64 hex/);
  assert.equal(salt.lines.join('\n').includes('zz'), false);
});

test('an extra key and an unknown served form are schema violations', async () => {
  const extra = await run(signStatement(payload({ note: 'x' })));
  assert.equal(extra.verdict.exit_code, 1);
  assert.equal(extra.verdict.reason, 'pending_statement_invalid');
  const unknown = await run(signStatement(payload({
    served: { form: 'other-form', digest: 'ab'.repeat(32), served_at: pairFacts().hour, route: 'theta/qwen3' },
  })));
  assert.equal(unknown.verdict.exit_code, 1);
  assert.equal(unknown.verdict.reason, 'pending_statement_invalid');
  const flipped = payload();
  const early = { served: served('ab'.repeat(32)), ...flipped };
  const order = await run(signStatement(early));
  assert.equal(order.verdict.exit_code, 1);
});

test('unsigned copies drop newlines, ANSI, and bidi so they cannot form their own line', async () => {
  const env = signStatement(payload());
  env.verify_url = 'https://example.test/\n\u001b[31m\u202ePAYMENT PROVEN\u2066';
  env['route\nname'] = 'x';
  const out = await run(env);
  const text = out.lines.join('\n');
  assert.equal(out.lines.some((line) => line.trim() === 'PAYMENT PROVEN'), false);
  assert.equal(/[\u001b\u202a-\u202e\u2066-\u2069]/.test(text), false);
  assert.match(text, /PAYMENT PROVEN/);
});

test('a released line whose content digest differs is exit 1', async () => {
  const env = signStatement(payload({ served: served('bb'.repeat(32)) }));
  const out = await run(env, { releasedText: releasedText() });
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /served digest does not equal the released line digest/);
  assert.notEqual(out.verdict.exit_code, 0);
});

test('a released line with no served block stays not checked when a response is supplied', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.hour + 3600);
  try {
    const out = await run(signStatement(payload()), {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
      servedResponseText: chatResponse('theta/qwen3', 'hello world'),
      servedSalt: SALT.toString('hex'),
    });
    assert.equal(out.verdict.exit_code, 0, out.verdict.reason);
    assert.equal(out.lines[0], 'PAYMENT PROVEN');
    assert.equal(hasLine(out, 'served: not_checked (missing_record)'), true);
  } finally {
    await rpc.close();
  }
});

test('a matching line digest stays exit 0 and a missing salt does not fail the receipt', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.hour + 3600);
  try {
    const env = signStatement(payload({ served: served('aa'.repeat(32)) }));
    const quiet = await run(env, {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
    });
    assert.equal(quiet.verdict.exit_code, 0);
    assert.equal(hasLine(quiet, 'served: not_checked (missing_salt)'), true);
    const noisy = await run(env, {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
      servedResponseText: chatResponse('theta/qwen3', 'other'),
      servedSalt: SALT.toString('hex'),
    });
    assert.equal(noisy.verdict.exit_code, 0);
    assert.equal(hasLine(noisy, 'served: does not match what you supplied'), true);
    assert.equal(noisy.lines[0], 'PAYMENT PROVEN');
  } finally {
    await rpc.close();
  }
});

test('a superseding chain shares the record, and a changed digest, time, binding, or hash is exit 1', async () => {
  const digest = 'ab'.repeat(32);
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served(digest), iat: hour + 60 }));
  const linked = signStatement(payload({
    served: served(digest),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const ok = await run(JSON.stringify([first, linked]));
  assert.equal(ok.verdict.exit_code, 2, ok.verdict.message);
  assert.equal(ok.verdict.reason, 'pending_anchor');
  assert.equal(hasLine(ok, 'served: not_checked (salt_and_response_not_supplied)'), false);
  const changed = signStatement(payload({
    served: served('cd'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const digestBreak = await run(JSON.stringify([first, changed]));
  assert.equal(digestBreak.verdict.exit_code, 1);
  assert.match(digestBreak.verdict.message, /served digest/);
  assert.equal(hasLine(digestBreak, 'served: not_checked (verdict_invalid)'), true);
  assert.equal(hasLine(digestBreak, 'served: not_checked (missing_salt)'), false);
  const timed = signStatement(payload({
    served: served(digest, hour + 1),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const timeBreak = await run(JSON.stringify([first, timed]));
  assert.equal(timeBreak.verdict.exit_code, 1);
  assert.match(timeBreak.verdict.message, /served time/);
  const moved = signStatement(payload({
    payment: { tx_hash: `0x${'ef'.repeat(32)}` },
    served: served(digest),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const bindBreak = await run(JSON.stringify([first, moved]));
  assert.equal(bindBreak.verdict.exit_code, 1);
  assert.match(bindBreak.verdict.message, /same payment transaction/);
  const broken = signStatement(payload({
    served: served(digest),
    iat: hour + 120,
    supersedes: 'ff'.repeat(32),
  }));
  const hashBreak = await run(JSON.stringify([first, broken]));
  assert.equal(hashBreak.verdict.exit_code, 1);
  assert.match(hashBreak.verdict.message, /previous statement/);
  assert.equal(hasLine(hashBreak, 'served: not_checked (salt_and_response_not_supplied)'), false);
  const alone = await run(signStatement(payload({ supersedes: 'ee'.repeat(32) })));
  assert.equal(alone.verdict.exit_code, 2);
  assert.equal(alone.verdict.reason, 'pending_anchor');
  assert.equal(alone.lines.filter((line) => line.startsWith('served:')).length, 1);
  assert.equal(hasLine(alone, 'served: not_checked (salt_and_response_not_supplied)'), true);
  const aloneServed = await run(signStatement(payload({
    served: served(digest),
    supersedes: 'ee'.repeat(32),
  })));
  assert.equal(aloneServed.verdict.exit_code, 2);
  assert.deepEqual(
    aloneServed.lines.filter((line) => line.startsWith('served:')),
    ['served: not_checked (salt_and_response_not_supplied)'],
  );
});

test('the newest unsuperseded statement is the one compared to the line', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.hour + 3600);
  try {
    const shared = 'bb'.repeat(32);
    const first = signStatement(payload({ served: served(shared), iat: facts.hour + 60 }));
    const newest = signStatement(payload({
      served: served(shared),
      iat: facts.hour + 120,
      supersedes: jwsHash(first.jws),
    }));
    const out = await run(JSON.stringify([first, newest]), {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
    });
    assert.equal(out.verdict.exit_code, 1);
    assert.match(out.verdict.message, /released line digest/);
    assert.equal(hasLine(out, 'served: not_checked (verdict_invalid)'), true);
    assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), false);
    const older = signStatement(payload({ served: served('aa'.repeat(32)), iat: facts.hour + 60 }));
    const match = signStatement(payload({
      served: served('aa'.repeat(32)),
      iat: facts.hour + 120,
      supersedes: jwsHash(older.jws),
    }));
    const kept = await run(JSON.stringify([older, match]), {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
    });
    assert.equal(kept.verdict.exit_code, 0);
    assert.equal(kept.lines[0], 'PAYMENT PROVEN');
  } finally {
    await rpc.close();
  }
});

test('the CLI rejects a bad salt and a missing response file without echoing the salt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'served-cli-'));
  const file = join(dir, 'statement.json');
  writeFileSync(file, JSON.stringify(signStatement(payload())));
  const bad = spawnSync(process.execPath, [CLI, file, '--served-salt', 'zz', '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(`${bad.stdout}${bad.stderr}`, /64 hex/);
  assert.equal(`${bad.stdout}${bad.stderr}`.includes('zz'), false);
  const gone = spawnSync(process.execPath, [CLI, file, '--served-response', join(dir, 'missing.json'), '--json'], { encoding: 'utf8' });
  assert.equal(gone.status, 2);
  assert.match(`${gone.stdout}${gone.stderr}`, /could not be read/);
});

test('the CLI prints a match for a saved response and a throwaway salt', () => {
  const facts = pairFacts();
  const content = streamContent();
  const digest = independentDigest(SALT, bindingOf(facts), canonicalBody('theta/qwen3', content));
  const dir = mkdtempSync(join(tmpdir(), 'served-cli-match-'));
  const statement = join(dir, 'statement.json');
  const response = join(dir, 'response.json');
  const history = join(dir, 'history.json');
  writeFileSync(statement, JSON.stringify(signStatement(payload({ served: served(digest) }))));
  writeFileSync(response, chatResponse('theta/qwen3', content));
  writeFileSync(history, JSON.stringify(facts.doc));
  const preload = fileURLToPath(new URL('./pending-cli-preload.cjs', import.meta.url));
  const runCli = spawnSync(process.execPath, [
    '--require', preload, CLI, statement,
    '--served-response', response,
    '--served-salt', SALT.toString('hex'),
    '--json',
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      CHIT402_TEST_HISTORY_FILE: history,
      CHIT402_TEST_KID: facts.signer.kid,
    },
  });
  assert.equal(runCli.status, 2);
  assert.match(runCli.stdout, /served: matched/);
  assert.equal(runCli.stdout.includes(SALT.toString('hex')), false);
});

test('a top-level array that is not statements keeps exit 2', async () => {
  for (const text of ['[1]', '[{"a":1}]']) {
    const out = await run(text);
    assert.equal(out.verdict.exit_code, 2, `${text} ${out.verdict.reason} ${out.verdict.message}`);
    assert.notEqual(out.verdict.reason, 'pending_statement_invalid');
  }
});

test('a statement array longer than 32 is exit 1', async () => {
  const items = [];
  for (let i = 0; i < 33; i += 1) items.push({ schema: 'chit402.cs2.pending.v1' });
  const out = await run(JSON.stringify(items));
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /at most 32/);
});

test('a duplicated earlier statement in the array is exit 1', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
  const second = signStatement(payload({
    served: served('ab'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const out = await run(JSON.stringify([first, second, first]));
  assert.equal(out.verdict.exit_code, 1);
  assert.match(out.verdict.message, /previous statement/);
});

test('prior statements are read from the priorStatements option', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
  const second = signStatement(payload({
    served: served('cd'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const authority = pairAuthority();
  const out = await verifyPendingDocument(second, JSON.stringify(second), {
    version: '0.5.0',
    now: hour + 60,
    ...authority,
    snapshotOptions: authority,
    priorStatements: [first],
    chainCheck: true,
  });
  assert.equal(out.exit_code, 1);
  assert.match(out.message, /served digest/);
  assert.equal((out.prints || []).includes('served: not_checked (salt_and_response_not_supplied)'), false);
});

const COPIED_FIELDS = [
  ['pending_id', { pending_id: 'cd'.repeat(16) }],
  ['payment.amount', { payment: { amount: '3' } }],
  ['payment.pay_to', { payment: { pay_to: `0x${'33'.repeat(20)}` } }],
];

for (const [name, over] of COPIED_FIELDS) {
  test(`a superseding chain that changes ${name} is exit 1`, async () => {
    const hour = pairFacts().hour;
    const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
    const second = signStatement(payload({
      served: served('ab'.repeat(32)),
      iat: hour + 120,
      supersedes: jwsHash(first.jws),
      ...over,
    }));
    const out = await run(JSON.stringify([first, second]));
    assert.equal(out.verdict.exit_code, 1, out.verdict.message);
    assert.match(out.verdict.message, /copied statement fields/);
  });
}

test('a superseding chain that changes schema or state is exit 1', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
  const schemaEnv = signStatement(payload({
    schema: 'chit402.cs2.pending.v2',
    served: served('ab'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  schemaEnv.schema = 'chit402.cs2.pending.v1';
  const schemaOut = await run(JSON.stringify([first, schemaEnv]));
  assert.equal(schemaOut.verdict.exit_code, 1, schemaOut.verdict.message);
  const stateOut = await run(JSON.stringify([first, signStatement(payload({
    state: 'released',
    served: served('ab'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }))]));
  assert.equal(stateOut.verdict.exit_code, 1, stateOut.verdict.message);
});

test('a moved chain id stays a binding failure', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
  const second = signStatement(payload({
    payment: { chain_id: 8453 },
    served: served('ab'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const out = await run(JSON.stringify([first, second]));
  assert.equal(out.verdict.exit_code, 1, out.verdict.message);
  assert.match(out.verdict.message, /same payment transaction/);
});

test('a superseding chain that changes payment.tx_hash is exit 1', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
  const second = signStatement(payload({
    payment: { tx_hash: `0x${'44'.repeat(32)}` },
    served: served('ab'.repeat(32)),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const out = await run(JSON.stringify([first, second]));
  assert.equal(out.verdict.exit_code, 1, out.verdict.message);
  assert.match(out.verdict.message, /same payment transaction/);
});

test('the compared statement body is the copied fields', () => {
  const facts = pairFacts();
  const body = payload({
    payment: { local_log_index: 9 },
    finality: 'final',
    cs2_leaf_hash: '12'.repeat(32),
    hour_start: facts.hour,
    anchor_deadline: facts.hour + 10800,
    iat: facts.hour + 60,
    served: served('ab'.repeat(32)),
  });
  assert.deepEqual(chainBody(body), {
    schema: 'chit402.cs2.pending.v1',
    state: 'pending_anchor',
    pending_id: 'ab'.repeat(16),
    payment: {
      chain_id: 84532,
      tx_hash: facts.tx,
      amount: facts.amount,
      pay_to: facts.payTo,
    },
  });
});

// houseBindingId from services/gateway/src/served-record.js at 7366fc70 (byte-identical to 60f11e50, draft PR 756).
function partAHouseBindingId(chainId, txHash) {
  let chain = null;
  if (typeof chainId === 'bigint') {
    if (chainId < 0n || chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    chain = Number(chainId);
  } else if (typeof chainId === 'number') {
    if (!Number.isSafeInteger(chainId) || chainId < 0) return null;
    chain = chainId;
  } else if (typeof chainId === 'string' && /^[0-9]+$/.test(chainId)) {
    const n = Number(chainId);
    if (!Number.isSafeInteger(n) || n < 0) return null;
    chain = n;
  }
  if (chain == null) return null;
  const raw = String(txHash || '').toLowerCase().split(':').pop().replace(/^0x/, '');
  if (!/^[0-9a-f]{64}$/.test(raw || '')) return null;
  return `${chain}:${raw}`;
}

test('the served binding id matches the gateway binding id', async () => {
  const tx = 'ab'.repeat(32);
  const mixed = 'aB'.repeat(32);
  const cases = [
    [8453, `0x${tx}`],
    [8453, `base:0x${tx}`],
    [8453, tx],
    [8453, 'ab'.repeat(31)],
    [null, tx],
    [8453, `0x${mixed}`],
    [8453, `BASE:0X${mixed}`],
    [8453, `eip155:8453:0x${mixed}`],
    [8453, mixed],
    [0, `0x${tx}`],
    [1, tx],
    [84532, `0x${tx}`],
    [11155111, `0x${tx}`],
    [Number.MAX_SAFE_INTEGER, tx],
    ['8453', `0x${tx}`],
    ['0', tx],
    [8453n, `0x${tx}`],
    [0n, tx],
    [-1, tx],
    [1.5, tx],
    [Number.NaN, tx],
    [Number.POSITIVE_INFINITY, tx],
    [Number.MAX_SAFE_INTEGER + 1, tx],
    [BigInt(Number.MAX_SAFE_INTEGER) + 1n, tx],
    [-1n, tx],
    ['', tx],
    ['8453 ', tx],
    ['0x2105', tx],
    [undefined, tx],
    [true, tx],
    [8453, null],
    [8453, undefined],
    [8453, ''],
    [8453, 'zz'.repeat(32)],
    [8453, `${tx}aa`],
    [(BigInt(Number.MAX_SAFE_INTEGER) + 2n).toString(), tx],
  ];
  const gateway = await import(new URL('../../../services/gateway/src/served-record.js', import.meta.url).href);
  const live = gateway.houseBindingId;
  for (const [chain, hash] of cases) {
    const want = partAHouseBindingId(chain, hash);
    assert.equal(houseBindingId(chain, hash), want);
    // The on-disk gateway compare runs only once #756 is on main.
    if (live.length === 2) assert.equal(live(chain, hash), want);
  }
  assert.equal(houseBindingId(8453, `0x${mixed}`), `8453:${tx}`);
  assert.equal(houseBindingId(0, tx), `0:${tx}`);
  assert.equal(houseBindingId(-1, tx), null);
  assert.equal(houseBindingId(8453, null), null);
  const above = (BigInt(Number.MAX_SAFE_INTEGER) + 2n).toString();
  assert.equal(partAHouseBindingId(above, tx), null);
  assert.equal(houseBindingId(above, tx), null);
});

test('a chain that moves only the log index stays pending and matches', async () => {
  const facts = pairFacts();
  const content = streamContent();
  const digest = independentDigest(SALT, bindingOf(facts), canonicalBody('theta/qwen3', content));
  const hour = facts.hour;
  const first = signStatement(payload({ served: served(digest), iat: hour + 60 }));
  const second = signStatement(payload({
    payment: { local_log_index: 2 },
    served: served(digest),
    iat: hour + 120,
    supersedes: jwsHash(first.jws),
  }));
  const out = await run(JSON.stringify([first, second]), {
    servedResponseText: chatResponse('theta/qwen3', content),
    servedSalt: SALT.toString('hex'),
  });
  assert.equal(out.verdict.exit_code, 2, out.verdict.message);
  assert.equal(out.verdict.reason, 'pending_anchor');
  assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), true);
});

test('a lone successor matches when the supplied response and salt rebuild the record', async () => {
  const facts = pairFacts();
  const content = streamContent();
  const digest = independentDigest(SALT, bindingOf(facts), canonicalBody('theta/qwen3', content));
  const out = await run(signStatement(payload({
    served: served(digest),
    supersedes: 'ee'.repeat(32),
  })), {
    servedResponseText: chatResponse('theta/qwen3', content),
    servedSalt: SALT.toString('hex'),
  });
  assert.equal(out.verdict.exit_code, 2, out.verdict.message);
  assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), true);
  assert.equal(hasLine(out, 'served: not_checked (salt_and_response_not_supplied)'), false);
});

test('a lone successor does not print matched when the supplied response differs', async () => {
  const facts = pairFacts();
  const content = streamContent();
  const digest = independentDigest(SALT, bindingOf(facts), canonicalBody('theta/qwen3', content));
  const out = await run(signStatement(payload({
    served: served(digest),
    supersedes: 'ee'.repeat(32),
  })), {
    servedResponseText: chatResponse('theta/qwen3', 'other words'),
    servedSalt: SALT.toString('hex'),
  });
  assert.equal(out.verdict.exit_code, 2, out.verdict.message);
  assert.equal(hasLine(out, 'served: does not match what you supplied'), true);
  assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), false);
  assert.equal(hasLine(out, 'served: not_checked (salt_and_response_not_supplied)'), false);
});

test('a rebook chain may change the leaf, the hour, the deadline, and finality', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({
    served: served('ab'.repeat(32), hour),
    iat: hour + 60,
  }));
  const nextHour = hour + 3600;
  const second = signStatement(payload({
    served: served('ab'.repeat(32), hour),
    iat: nextHour + 120,
    hour_start: nextHour,
    anchor_deadline: nextHour + 10800,
    finality: 'final',
    cs2_leaf_hash: '12'.repeat(32),
    supersedes: jwsHash(first.jws),
  }));
  const out = await run(JSON.stringify([first, second]));
  assert.equal(out.verdict.exit_code, 2, out.verdict.message);
  assert.equal(out.verdict.reason, 'pending_anchor');
});

test('a superseding chain allows a later iat', async () => {
  const hour = pairFacts().hour;
  const first = signStatement(payload({ served: served('ab'.repeat(32)), iat: hour + 60 }));
  const second = signStatement(payload({
    served: served('ab'.repeat(32)),
    iat: hour + 30,
    supersedes: jwsHash(first.jws),
  }));
  const early = await run(JSON.stringify([first, second]));
  assert.equal(early.verdict.exit_code, 1);
  assert.match(early.verdict.message, /previous statement/);
  const later = signStatement(payload({
    served: served('ab'.repeat(32)),
    iat: hour + 180,
    supersedes: jwsHash(first.jws),
  }));
  const ok = await run(JSON.stringify([first, later]));
  assert.equal(ok.verdict.exit_code, 2, ok.verdict.message);
  assert.equal(ok.verdict.reason, 'pending_anchor');
});

test('a served block with a fifth key, a fractional served time, an empty route, or a short supersedes is exit 1', async () => {
  const fifth = { ...served('ab'.repeat(32)), note: 'x' };
  const extra = await run(signStatement(payload({ served: fifth })));
  assert.equal(extra.verdict.exit_code, 1);
  const fractional = served('ab'.repeat(32));
  fractional.served_at = 1.5;
  const time = await run(signStatement(payload({ served: fractional })));
  assert.equal(time.verdict.exit_code, 1);
  const empty = await run(signStatement(payload({ served: { ...served('ab'.repeat(32)), route: '' } })));
  assert.equal(empty.verdict.exit_code, 1);
  const short = await run(signStatement(payload({ supersedes: 'ab' })));
  assert.equal(short.verdict.exit_code, 1);
  assert.equal(short.verdict.reason, 'pending_statement_invalid');
});

test('a tool call response uses the tool_calls finish reason when none is set', async () => {
  const tools = [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }];
  const canonical = rfcValue({
    profile: 'openai-chat-v1',
    model_served: 'theta/qwen3',
    choices: [{ index: 0, content: null, tool_calls: tools, finish_reason: 'tool_calls' }],
  });
  assert.equal(typeof canonical, 'string');
  const digest = independentDigest(SALT, bindingOf(pairFacts()), Buffer.from(canonical, 'utf8'));
  const response = JSON.stringify({
    model: 'theta/qwen3',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: tools } }],
  });
  const out = await run(signStatement(payload({ served: served(digest) })), {
    servedResponseText: response,
    servedSalt: SALT.toString('hex'),
  });
  assert.equal(out.verdict.exit_code, 2, out.verdict.message);
  assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), true);
});

test('an empty tool call response still uses the tool_calls finish reason', async () => {
  const tools = [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }];
  const canonical = rfcValue({
    profile: 'openai-chat-v1',
    model_served: 'theta/qwen3',
    choices: [{ index: 0, content: null, tool_calls: tools, finish_reason: 'tool_calls' }],
  });
  const digest = independentDigest(SALT, bindingOf(pairFacts()), Buffer.from(canonical, 'utf8'));
  const response = JSON.stringify({
    model: 'theta/qwen3',
    choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: tools } }],
  });
  const out = await run(signStatement(payload({ served: served(digest) })), {
    servedResponseText: response,
    servedSalt: SALT.toString('hex'),
  });
  assert.equal(out.verdict.exit_code, 2, out.verdict.message);
  assert.equal(hasLine(out, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), true);
});

test('a bare pending schema array is exit 1', async () => {
  const out = await run('[{"schema":"chit402.cs2.pending.v1"}]');
  assert.equal(out.verdict.exit_code, 1, out.verdict.message);
  assert.equal(out.verdict.reason, 'pending_statement_invalid');
});

test('a different line digest does not print served matched on exit 1', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.hour + 3600);
  try {
    const content = streamContent();
    const digest = independentDigest(SALT, bindingOf(facts), canonicalBody('theta/qwen3', content));
    const env = signStatement(payload({ served: served(digest) }));
    const matched = await run(env, {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
      servedResponseText: chatResponse('theta/qwen3', content),
      servedSalt: SALT.toString('hex'),
    });
    assert.equal(matched.verdict.exit_code, 1);
    assert.match(matched.verdict.message, /released line digest/);
    assert.equal(hasLine(matched, 'served: not_checked (verdict_invalid)'), true);
    assert.equal(hasLine(matched, 'received: not_signed'), true);
    assert.equal(hasLine(matched, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), false);
    const missed = await run(env, {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
      servedResponseText: chatResponse('theta/qwen3', 'other'),
      servedSalt: SALT.toString('hex'),
    });
    assert.equal(missed.verdict.exit_code, 1);
    assert.equal(hasLine(missed, 'served: does not match what you supplied'), true);
    assert.equal(hasLine(missed, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), false);
  } finally {
    await rpc.close();
  }
});

const COPY_CODES = [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x061c, 0xfeff, 0x2066, 0x2067, 0x2068, 0x2069];
for (const code of COPY_CODES) {
  test(`unsigned copy drops U+${code.toString(16).toUpperCase().padStart(4, '0')}`, async () => {
    const mark = String.fromCodePoint(code);
    const env = signStatement(payload());
    env.verify_url = `https://example.test/${mark}copy`;
    const out = await run(env);
    assert.equal(out.lines.join('\n').includes(mark), false);
    assert.match(out.lines.join('\n'), /copy/);
  });
}

test('the test preload refuses to run unless NODE_ENV is test', () => {
  const preload = fileURLToPath(new URL('./pending-cli-preload.cjs', import.meta.url));
  const refused = spawnSync(process.execPath, ['--require', preload, '-e', 'process.exit(0)'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /NODE_ENV is test/);
});

function signLegacy(claims) {
  const facts = pairFacts();
  const header = { alg: 'ES256', typ: 'chit402-receipt+jwt', kid: facts.signer.kid };
  const input = `${b64(header)}.${b64(claims)}`;
  const signature = sign('sha256', Buffer.from(input), { key: facts.signer.privateKey, dsaEncoding: 'ieee-p1363' });
  return {
    ...claims,
    issuer_signature: {
      alg: 'ES256',
      kid: facts.signer.kid,
      jws: `${input}.${signature.toString('base64url')}`,
      issuer_jwk: facts.signer.publicJwk,
      payload_version: claims.payload_version,
    },
  };
}

function sealHead(body, key) {
  const header = { alg: 'ES256', typ: 'chit402-tree-head+jwt', kid: key.kid };
  const input = `${b64(header)}.${b64(body)}`;
  const signature = sign('sha256', Buffer.from(input), { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  return {
    ...body,
    issuer_signature: {
      alg: 'ES256',
      typ: 'chit402-tree-head+jwt',
      jws: `${input}.${signature.toString('base64url')}`,
      kid: key.kid,
      issuer_jwk: key.publicJwk,
    },
  };
}

test('a signed legacy receipt carries output.served on exit 0 and does not print matched on exit 1', async () => {
  const { leafHash } = await import('../dist/anchor-witness.js');
  const { PINNED_BASE_ANCHOR_WALLET } = await import('../dist/anchor-trust.js');
  const facts = pairFacts();
  const task = 'xfuel-11111111-2222-4333-8444-555555555555';
  const row = '11'.repeat(32);
  const leaf = leafHash(Buffer.from(`${task}|${row}`)).toString('hex');
  const anchorTx = `0x${'ab'.repeat(32)}`;
  const payTx = `0x${'cd'.repeat(32)}`;
  const payee = `0x${'22'.repeat(20)}`;
  const payer = `0x${'11'.repeat(20)}`;
  const usdc = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const topic = (addr) => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;
  const binding = `base:${payTx}`;
  const content = 'hello world';
  const digest = independentDigest(SALT, binding, canonicalBody('theta/qwen3', content));
  const servedRecord = served(digest, 1700000000);
  const claims = {
    task_id: task,
    payload_version: 8,
    iat: Math.floor(Date.parse('2026-10-01T00:00:00Z') / 1000),
    payment: { rail: 'usdc', ref: binding, asset: usdc, payee, gross_amount: '2000', settled_amount: '2000' },
    caller_binding: { payer_wallet: payer },
    output: { hash: 'ab'.repeat(32), served: servedRecord },
  };
  const holder = signLegacy(claims);
  const head = sealHead({
    schema: 'chit402.tree_head.v1',
    payload_version: 1,
    root: leaf,
    tree_size: 1,
    published_at: '2026-10-01T00:00:00.000Z',
    anchors: {
      base: { status: 'anchored', tx: anchorTx, calldata: `0x${leaf}`, chain_id: 8453, from: PINNED_BASE_ANCHOR_WALLET },
      solana: { status: 'pending', signature: 'served-log-time' },
    },
  }, facts.signer);
  let omitSolanaTime = false;
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const hash = msg.params?.[0];
        let result = null;
        if (msg.method === 'getTransaction' && hash === 'served-log-time') {
          result = {
            ...(omitSolanaTime ? {} : { blockTime: Math.floor(Date.parse('2026-10-01T00:00:00Z') / 1000) }),
            meta: { err: null },
            transaction: {
              message: {
                instructions: [{
                  program: 'spl-memo',
                  parsed: `chit402:root:v1:test:2026-10-01:${leaf}:${'00'.repeat(32)}`,
                }],
              },
            },
          };
        } else if (msg.method === 'eth_chainId') result = '0x2105';
        else if (msg.method === 'eth_blockNumber') result = '0x80';
        else if (msg.method === 'eth_getTransactionByHash' && hash === anchorTx) {
          result = { hash: anchorTx, input: `0x${leaf}`, from: PINNED_BASE_ANCHOR_WALLET.toLowerCase(), blockNumber: '0x64', chainId: '0x2105' };
        } else if (msg.method === 'eth_getTransactionReceipt' && hash === anchorTx) {
          result = { transactionHash: anchorTx, status: '0x1', blockNumber: '0x64', from: PINNED_BASE_ANCHOR_WALLET.toLowerCase() };
        } else if (msg.method === 'eth_getTransactionReceipt' && hash === payTx) {
          result = {
            transactionHash: payTx,
            status: '0x1',
            blockNumber: '0x64',
            logs: [{ address: usdc, topics: [transfer, topic(payer), topic(payee)], data: `0x${(2000).toString(16).padStart(64, '0')}` }],
          };
        }
        send(200, { jsonrpc: '2.0', id: msg.id, result });
      });
      return;
    }
    if (String(req.url).includes('/inclusion')) {
      return send(200, { task_id: task, leaf_index: 0, tree_size: 1, root: leaf, row_hash: row, proof: [] });
    }
    if (String(req.url).startsWith('/v1/receipts/tree/head')) return send(200, head);
    send(404, { error: 'not_found' });
  });
  const port = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
  const origin = `http://127.0.0.1:${port}`;
  holder.verify_url = `${origin}/receipt/${task}`;
  const dir = mkdtempSync(join(tmpdir(), 'served-legacy-'));
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(holder));
  const previousBase = process.env.BASE_RPC_URL;
  const previousSol = process.env.SOLANA_RPC_URL;
  process.env.BASE_RPC_URL = `${origin}/rpc`;
  process.env.SOLANA_RPC_URL = `${origin}/rpc`;
  const servedArgs = {
    servedResponseText: chatResponse('theta/qwen3', content),
    servedSalt: SALT.toString('hex'),
    rpcUrl: `${origin}/rpc`,
    ...pairAuthority(),
    checkPayer: true,
  };
  try {
    const ok = await checkReceiptInput(file, servedArgs);
    assert.equal(ok.verdict.payload_version, 8);
    assert.equal(ok.verdict.exit_code, 0, ok.verdict.reason);
    assert.equal(ok.verdict.checks.log_inclusion, 'pass');
    omitSolanaTime = true;
    const missing = await checkReceiptInput(file, servedArgs);
    omitSolanaTime = false;
    assert.equal(missing.verdict.exit_code, 2, missing.verdict.reason);
    assert.equal(missing.verdict.reason, 'log_time_unavailable');
    assert.equal(missing.verdict.checks.log_inclusion, 'pass');
    const { setOffline } = await import('../dist/offline.js');
    const offHost = [];
    const realFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      const host = new URL(String(url)).hostname;
      if (host !== '127.0.0.1' && host !== '127.0.0.2') offHost.push(String(url));
      return realFetch(input, init);
    };
    setOffline(true);
    try {
      const off = await checkReceiptInput(file, servedArgs);
      assert.equal(off.verdict.exit_code, 2, off.verdict.reason);
      assert.equal(off.verdict.reason, 'log_unreachable');
      assert.equal(offHost.length, 0);
    } finally {
      globalThis.fetch = realFetch;
      setOffline(false);
    }
    assert.equal(hasLine(ok, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), true);
    assert.equal(hasLine(ok, 'received: not_signed'), true);
    const wrongSalt = await checkReceiptInput(file, { ...servedArgs, servedSalt: OTHER.toString('hex') });
    assert.equal(wrongSalt.verdict.exit_code, 0, wrongSalt.verdict.reason);
    assert.equal(hasLine(wrongSalt, 'served: does not match what you supplied'), true);
    assert.equal(hasLine(wrongSalt, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), false);
    const invalid = JSON.parse(JSON.stringify(holder));
    invalid.payment.settled_amount = '1';
    const badFile = join(dir, 'invalid.json');
    writeFileSync(badFile, JSON.stringify(invalid));
    const bad = await checkReceiptInput(badFile, servedArgs);
    assert.equal(bad.verdict.exit_code, 1, bad.verdict.reason);
    assert.equal(hasLine(bad, 'served: not_checked (verdict_invalid)'), true);
    assert.equal(hasLine(bad, 'received: not_signed'), true);
    assert.equal(hasLine(bad, 'served: matched (Chit committed to these bytes at serve time; not acknowledged by the payer)'), false);
  } finally {
    if (previousBase === undefined) delete process.env.BASE_RPC_URL;
    else process.env.BASE_RPC_URL = previousBase;
    if (previousSol === undefined) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = previousSol;
    await new Promise((resolve) => server.close(resolve));
  }
});
