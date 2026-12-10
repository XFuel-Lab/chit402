/**
 * Served record on a pending statement. Throwaway keys and loopback RPC only.
 * The digest below is computed in this file. It does not import the gateway.
 */
import { createHash, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkReceiptInput } from '../dist/check-input.js';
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
  return `84532:${facts.tx.slice(2).toLowerCase()}:1`;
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
  const first = signStatement(payload({ pending_id: 'aa'.repeat(16), served: served(digest) }));
  const linked = signStatement(payload({
    pending_id: 'bb'.repeat(16),
    served: served(digest),
    supersedes: jwsHash(first.jws),
  }));
  const ok = await run(JSON.stringify([first, linked]));
  assert.equal(ok.verdict.exit_code, 2, ok.verdict.message);
  assert.equal(ok.verdict.reason, 'pending_anchor');
  const changed = signStatement(payload({
    pending_id: 'bb'.repeat(16),
    served: served('cd'.repeat(32)),
    supersedes: jwsHash(first.jws),
  }));
  const digestBreak = await run(JSON.stringify([first, changed]));
  assert.equal(digestBreak.verdict.exit_code, 1);
  assert.match(digestBreak.verdict.message, /served digest/);
  const timed = signStatement(payload({
    pending_id: 'bb'.repeat(16),
    served: served(digest, pairFacts().hour + 1),
    supersedes: jwsHash(first.jws),
  }));
  const timeBreak = await run(JSON.stringify([first, timed]));
  assert.equal(timeBreak.verdict.exit_code, 1);
  assert.match(timeBreak.verdict.message, /served time/);
  const moved = signStatement(payload({
    pending_id: 'bb'.repeat(16),
    payment: { tx_hash: `0x${'ef'.repeat(32)}` },
    served: served(digest),
    supersedes: jwsHash(first.jws),
  }));
  const bindBreak = await run(JSON.stringify([first, moved]));
  assert.equal(bindBreak.verdict.exit_code, 1);
  assert.match(bindBreak.verdict.message, /payment binding/);
  const broken = signStatement(payload({
    pending_id: 'bb'.repeat(16),
    served: served(digest),
    supersedes: 'ff'.repeat(32),
  }));
  const hashBreak = await run(JSON.stringify([first, broken]));
  assert.equal(hashBreak.verdict.exit_code, 1);
  assert.match(hashBreak.verdict.message, /previous statement/);
  const alone = await run(signStatement(payload({ supersedes: 'ee'.repeat(32) })));
  assert.equal(alone.verdict.exit_code, 1);
  assert.match(alone.verdict.message, /previous statement/);
});

test('the newest unsuperseded statement is the one compared to the line', async () => {
  const facts = pairFacts();
  const rpc = await openPairRpc(facts.hour + 3600);
  try {
    const shared = 'bb'.repeat(32);
    const first = signStatement(payload({ pending_id: 'aa'.repeat(16), served: served(shared) }));
    const newest = signStatement(payload({
      pending_id: 'bb'.repeat(16),
      served: served(shared),
      supersedes: jwsHash(first.jws),
    }));
    const out = await run(JSON.stringify([first, newest]), {
      releasedText: rpc.receiptText,
      rpcUrls: rpc.urls,
      now: facts.hour,
    });
    assert.equal(out.verdict.exit_code, 1);
    assert.match(out.verdict.message, /released line digest/);
    const older = signStatement(payload({ pending_id: 'cc'.repeat(16), served: served('aa'.repeat(32)) }));
    const match = signStatement(payload({
      pending_id: 'dd'.repeat(16),
      served: served('aa'.repeat(32)),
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

test('the test preload refuses to run unless NODE_ENV is test', () => {
  const preload = fileURLToPath(new URL('./pending-cli-preload.cjs', import.meta.url));
  const refused = spawnSync(process.execPath, ['--require', preload, '-e', 'process.exit(0)'], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /NODE_ENV is test/);
});
