/**
 * The public box and the CLI share checkReceiptInput.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir } from './tmp-dirs.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const { checkReceiptInput, classifyReceiptInput, receiptIdFromTarget } = await import('../dist/check-input.js');
const { setOffline } = await import('../dist/offline.js');

const ID = 'chit-1ebc5616-d9ce-4da9-b56c-847062ff6b96';
const SHORT = 'chit-77976d36';
const FULL = 'chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304';
const OTHER_FULL = 'chit-99999999-1111-4111-8111-111111111111';
const LEGACY = 'xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';
const PAYEE = '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334';

function savedPublicShell() {
  const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
  const entry = tape.entries[`GET https://api.chit402.com/receipt/${LEGACY}?format=json`];
  return JSON.parse(entry.body);
}
const PASTE = JSON.stringify({
  task_id: ID,
  issuer_signature: { alg: 'ES256', kid: 'not-a-kid', jws: 'aaa.bbb.ccc' },
});

function cliText(args) {
  const proc = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 15000 });
  return proc;
}

test('a pasted receipt, an id, and a URL share one verdict', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/receipt/')) {
      return new Response(PASTE, { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error('unexpected fetch');
  };
  try {
    const pasted = await checkReceiptInput(PASTE, { publicInput: true });
    const byId = await checkReceiptInput(ID, { publicInput: true });
    const byUrl = await checkReceiptInput(`https://api.chit402.com/receipt/${ID}`, { publicInput: true });
    assert.equal(pasted.report, 'lines');
    assert.equal(pasted.verdict.result, byId.verdict.result);
    assert.equal(pasted.verdict.result, byUrl.verdict.result);
    assert.deepEqual(pasted.lines, byId.lines);
    assert.deepEqual(pasted.lines, byUrl.lines);
    assert.equal(pasted.lines[0] === 'INVALID' || pasted.lines[0] === 'COULD_NOT_CHECK' || pasted.lines[0] === 'VERIFIED', true);
    assert.ok(calls.some((url) => url.startsWith(`https://api.chit402.com/receipt/${ID}`)));
  } finally {
    globalThis.fetch = original;
  }
});

test('a public path is not read from disk', async () => {
  const dir = tempDir('check-input-');
  const file = join(dir, 'secret-receipt.json');
  const secret = 'disk-secret-not-for-the-box';
  writeFileSync(file, JSON.stringify({ task_id: ID, note: secret, issuer_signature: { jws: 'aaa.bbb.ccc' } }));
  const outcome = await checkReceiptInput(file, { publicInput: true });
  assert.equal(outcome.report, 'stderr');
  assert.equal(JSON.stringify(outcome).includes(secret), false);
  assert.equal(classifyReceiptInput(file), 'other');
});

test('a disallowed receipt URL is not fetched', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('should not fetch');
  };
  try {
    const outcome = await checkReceiptInput('https://evil.example/receipt/x', { publicInput: true });
    assert.equal(called, false);
    assert.equal(outcome.verdict.result, 'could_not_check');
    assert.equal(outcome.lines[0], 'COULD_NOT_CHECK');
    assert.match(outcome.lines.join('\n'), /The receipt could not be fetched\./);
  } finally {
    globalThis.fetch = original;
  }
});

test('a public issuer-history read error is COULD_NOT_CHECK', async () => {
  const snapshot = fileURLToPath(new URL('../issuer-history.snapshot.json', import.meta.url));
  const aside = `${snapshot}.aside-check`;
  renameSync(snapshot, aside);
  try {
    const outcome = await checkReceiptInput(PASTE, { publicInput: true });
    assert.equal(outcome.report, 'lines');
    assert.equal(outcome.verdict.result, 'could_not_check');
    assert.equal(outcome.verdict.exit_code, 2);
    assert.equal(outcome.verdict.reason, 'issuer_history_unavailable');
    assert.equal(outcome.lines[0], 'COULD_NOT_CHECK');
    assert.match(outcome.lines.join('\n'), /Issuer history could not be read\./);
    assert.match(outcome.lines.join('\n'), /The receipt could not be checked\./);
    assert.equal(/invalid/i.test(outcome.lines.join('\n')), false);
    assert.equal(JSON.stringify(outcome).includes(aside), false);
  } finally {
    renameSync(aside, snapshot);
  }
});

test('CLI lines for a file match checkReceiptInput', () => {
  const dir = tempDir('check-input-cli-');
  const file = join(dir, 'receipt.json');
  writeFileSync(file, PASTE);
  const run = cliText([file]);
  assert.equal(run.status, 1, run.stderr);
  return checkReceiptInput(PASTE, { publicInput: true }).then((outcome) => {
    assert.deepEqual(outcome.lines, run.stdout.trim().split('\n').filter((line) => line.length > 0));
    assert.equal(outcome.verdict.exit_code, run.status);
  });
});

test('username-only URL credentials, non-check id queries, and JSON arrays are classified', async () => {
  assert.equal(classifyReceiptInput('[{"task_id":"x"}]'), 'json');
  assert.equal(receiptIdFromTarget(`https://www.chit402.com/check?id=${FULL}`), FULL);
  assert.equal(receiptIdFromTarget(`https://www.chit402.com/r/${FULL}`), FULL);
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('should not fetch');
  };
  try {
    const creds = await checkReceiptInput(`https://user@api.chit402.com/r/${SHORT}`, { publicInput: true });
    assert.equal(called, false);
    assert.equal(creds.verdict.result, 'could_not_check');
    const other = await checkReceiptInput(`https://www.chit402.com/other?id=${SHORT}`, { publicInput: true });
    assert.equal(other.verdict.result === 'verified' || other.verdict.result === 'verified_public', false);
    assert.equal(receiptIdFromTarget(`https://www.chit402.com/other?id=${SHORT}`), null);
  } finally {
    globalThis.fetch = original;
  }
});

test('short-id redirects refuse a prefix mismatch, another port, a share path, and a 200 Location', async () => {
  const original = globalThis.fetch;
  const probe = `https://api.chit402.com/receipt/${SHORT}`;
  try {
    globalThis.fetch = async (url) => {
      if (String(url) === probe) {
        return new Response(null, { status: 302, headers: { location: `/receipt/${OTHER_FULL}` } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const mismatch = await checkReceiptInput(SHORT, { publicInput: true });
    assert.equal(mismatch.verdict.result, 'could_not_check');
    assert.equal(mismatch.verdict.reason, 'receipt_unavailable');

    globalThis.fetch = async (url) => {
      if (String(url) === `http://127.0.0.1:4001/receipt/${SHORT}`) {
        return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:9999/receipt/${FULL}` } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const crossPort = await checkReceiptInput(`http://127.0.0.1:4001/r/${SHORT}`);
    assert.equal(crossPort.verdict.result, 'could_not_check');

    globalThis.fetch = async (url) => {
      if (String(url) === probe) {
        return new Response(null, { status: 302, headers: { location: `/r/${FULL}` } });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    const share = await checkReceiptInput(SHORT, { publicInput: true });
    assert.equal(share.verdict.result, 'could_not_check');

    let followed = false;
    globalThis.fetch = async (url) => {
      if (String(url) === probe) {
        return new Response('ok', { status: 200, headers: { location: `/receipt/${FULL}` } });
      }
      followed = true;
      throw new Error(`unexpected fetch ${url}`);
    };
    const okLocation = await checkReceiptInput(SHORT, { publicInput: true });
    assert.equal(followed, false);
    assert.equal(okLocation.verdict.result, 'could_not_check');
  } finally {
    globalThis.fetch = original;
  }
});

test('publicInput refuses loopback short-id resolution and a resolved id must match the signed receipt', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('should not fetch');
  };
  try {
    const loopback = await checkReceiptInput(`http://127.0.0.1:9/r/${SHORT}`, { publicInput: true });
    assert.equal(called, false);
    assert.equal(loopback.verdict.result, 'could_not_check');
    assert.equal(loopback.verdict.exit_code, 2);
  } finally {
    globalThis.fetch = original;
  }

  const shell = savedPublicShell();
  globalThis.fetch = async (url) => {
    if (String(url) === `https://api.chit402.com/receipt/${SHORT}`) {
      return new Response(null, { status: 302, headers: { location: `/receipt/${FULL}` } });
    }
    if (String(url).startsWith(`https://api.chit402.com/receipt/${FULL}`)) {
      return new Response(JSON.stringify(shell), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const mismatch = await checkReceiptInput(SHORT, { publicInput: true });
    assert.equal(mismatch.verdict.result, 'invalid');
    assert.equal(mismatch.verdict.reason, 'claim_mismatch');
  } finally {
    globalThis.fetch = original;
  }
});

test('checkReceiptInput lines carry Amount, Payee, and Issued for a passing receipt', async () => {
  setOffline(true);
  try {
    const outcome = await checkReceiptInput(JSON.stringify(savedPublicShell()), { publicInput: true });
    assert.equal(outcome.verdict.result, 'verified_public', JSON.stringify(outcome.verdict));
    assert.equal(outcome.lines[0], 'VERIFIED_PUBLIC');
    assert.equal(outcome.lines.some((line) => line.startsWith('Amount:')), true);
    assert.equal(outcome.lines.some((line) => line.startsWith('Payee:')), true);
    assert.equal(outcome.lines.some((line) => line.startsWith('Issued:')), true);
    assert.equal(outcome.lines.includes(`Payee: ${PAYEE}`), true);
    assert.equal(outcome.lines.includes('Amount: 0.002 USDC on Base'), true);
    assert.equal(outcome.lines.includes('Issued: 2026-10-19'), true);
  } finally {
    setOffline(false);
  }
});
