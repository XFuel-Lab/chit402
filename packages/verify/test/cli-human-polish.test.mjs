/**
 * Human-first CLI polish: receipt targets, plain-English default output,
 * and the locked --json / exit-code contract.
 * Each check is a strict node:assert/strict assertion (ERR_ASSERTION on failure).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir } from './tmp-dirs.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const {
  classifyReceiptInput,
  receiptIdFromTarget,
  checkReceiptInput,
} = await import('../dist/check-input.js');
const {
  trimReceiptTarget,
  isFullReceiptId,
  isShortReceiptId,
  isReceiptIdInput,
  receiptIdFromKnownTarget,
  classifyNormalizedReceiptInput,
  normalizeReceiptTarget,
  receiptJsonUrlForId,
  receiptProbeUrlForId,
  fullReceiptIdFromRedirect,
  shortIdMatchesFullId,
  CHIT402_API_ORIGIN,
} = await import('../dist/receipt-target.js');
const {
  formatUsdcAmount,
  formatReceiptAmount,
  receiptFactsFromDocument,
  checkedSummaryLines,
  humanSummaryLines,
  humanCliLines,
  humanCliError,
  sanitizePrinted,
} = await import('../dist/cli-human.js');
const { setOffline } = await import('../dist/offline.js');
const { buildVerifyVerdict, humanVerdictLines } = await import('../dist/verdict.js');

const FULL = 'chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304';
const LEGACY = 'xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';
const SHORT = 'chit-77976d36';
const OTHER_FULL = 'chit-99999999-1111-4111-8111-111111111111';
const EM = '\u2014';
const PAYEE = '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

function holderJws(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256' }), 'utf8').toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = Buffer.alloc(64, 7).toString('base64url');
  return `${header}.${body}.${sig}`;
}

function holderDoc(claims, outer = {}) {
  return {
    ...outer,
    issuer_signature: { alg: 'ES256', jws: holderJws(claims) },
  };
}

function savedPublicShell() {
  const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
  const entry = tape.entries[`GET https://api.chit402.com/receipt/${LEGACY}?format=json`];
  return JSON.parse(entry.body);
}

function hasRawControlOrEscape(text) {
  return /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u001B\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(text);
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, ...env },
  });
}

function verifiedVerdict(extra = {}) {
  return {
    ...buildVerifyVerdict({
      version: '0.5.5',
      receiptId: FULL,
      displayId: FULL,
      signatureValid: true,
      signatureChecked: true,
      historyChecked: true,
      historyOk: true,
      logInclusion: 'pass',
      anchor: 'pass',
    }),
    ...extra,
  };
}

test('trim and id matchers accept chit and xfuel forms only', () => {
  assert.equal(trimReceiptTarget(`  ${FULL}  `), FULL);
  assert.equal(trimReceiptTarget(null), '');
  assert.equal(isFullReceiptId(FULL), true);
  assert.equal(isFullReceiptId(LEGACY), true);
  assert.equal(isFullReceiptId(` ${FULL} `), true);
  assert.equal(isFullReceiptId(SHORT), false);
  assert.equal(isFullReceiptId('chit-not-a-uuid'), false);
  assert.equal(isFullReceiptId(12), false);
  assert.equal(isShortReceiptId(SHORT), true);
  assert.equal(isShortReceiptId('xfuel-77976d36'), true);
  assert.equal(isShortReceiptId(FULL), false);
  assert.equal(isShortReceiptId('chit-77976d3'), false);
  assert.equal(isReceiptIdInput(FULL), true);
  assert.equal(isReceiptIdInput(SHORT), true);
  assert.equal(isReceiptIdInput('receipt.json'), false);
});

test('classifyReceiptInput treats short ids as ids and keeps files as other', () => {
  assert.equal(classifyReceiptInput(`  ${FULL}  `), 'id');
  assert.equal(classifyReceiptInput(SHORT), 'id');
  assert.equal(classifyReceiptInput(LEGACY), 'id');
  assert.equal(classifyReceiptInput('-'), 'stdin');
  assert.equal(classifyReceiptInput('{"task_id":"x"}'), 'json');
  assert.equal(classifyReceiptInput(`https://api.chit402.com/receipt/${FULL}`), 'url');
  assert.equal(classifyReceiptInput('receipt.json'), 'other');
  assert.equal(classifyNormalizedReceiptInput('receipt.json'), 'other');
  assert.equal(classifyReceiptInput('javascript:alert(1)'), 'other');
  assert.equal(classifyReceiptInput('file:///tmp/receipt.json'), 'other');
});

test('known Chit402 URLs yield the receipt id, including encoding and slash', () => {
  assert.equal(receiptIdFromKnownTarget(FULL), FULL);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com/r/${SHORT}`), SHORT);
  assert.equal(receiptIdFromKnownTarget(`https://chit402.com/r/${SHORT}/`), SHORT);
  assert.equal(receiptIdFromKnownTarget(`https://api.chit402.com/r/${SHORT}`), SHORT);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com/check?id=${FULL}`), FULL);
  assert.equal(receiptIdFromKnownTarget(`https://chit402.com/check/?id=${encodeURIComponent(FULL)}&utm=1`), FULL);
  assert.equal(receiptIdFromKnownTarget(`https://api.chit402.com/receipt/${FULL}?format=json`), FULL);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com/receipt/${FULL}/`), FULL);
  assert.equal(receiptIdFromKnownTarget(`https://chit402.com/receipt/${encodeURIComponent(FULL)}?format=json`), FULL);
  assert.equal(receiptIdFromKnownTarget(`http://127.0.0.1:9/r/${SHORT}`), SHORT);
  assert.equal(receiptIdFromKnownTarget(`http://localhost:9/check?id=${FULL}`), FULL);
  assert.equal(receiptIdFromTarget(`https://api.chit402.com/receipt/${FULL}?format=json`), FULL);
  assert.equal(receiptIdFromTarget(FULL), FULL);
  assert.equal(receiptIdFromTarget('./shell.json'), null);
  assert.equal(receiptIdFromTarget(`https://www.chit402.com/check?id=${FULL}`), FULL);
  assert.equal(receiptIdFromTarget(`https://www.chit402.com/r/${FULL}`), FULL);
  assert.equal(receiptIdFromTarget(`https://www.chit402.com/check?id=${SHORT}`), null);
  assert.equal(receiptIdFromTarget(`https://www.chit402.com/r/${SHORT}`), null);
});

test('untrusted hosts, schemes, credentials, and paths do not yield a known id', () => {
  assert.equal(receiptIdFromKnownTarget(`https://evil.example/r/${SHORT}`), null);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com.evil.example/r/${SHORT}`), null);
  assert.equal(receiptIdFromKnownTarget(`http://www.chit402.com/r/${SHORT}`), null);
  assert.equal(receiptIdFromKnownTarget(`https://user:pass@www.chit402.com/r/${SHORT}`), null);
  assert.equal(receiptIdFromKnownTarget(`https://user@api.chit402.com/r/${SHORT}`), null);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com/other?id=${SHORT}`), null);
  assert.equal(classifyReceiptInput('[{"task_id":"x"}]'), 'json');
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com:8443/r/${SHORT}`), null);
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/r/not-an-id'), null);
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/check'), null);
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/docs'), null);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com/r/${SHORT}/extra`), null);
  assert.equal(receiptIdFromKnownTarget('ftp://api.chit402.com/receipt/' + FULL), null);
  assert.equal(receiptIdFromKnownTarget('not a url'), null);
});

test('normalizeReceiptTarget rewrites share and check URLs and keeps API receipt URLs', () => {
  const share = normalizeReceiptTarget(`  https://www.chit402.com/r/${SHORT}  `);
  assert.equal(share.kind, 'url');
  assert.equal(share.id, SHORT);
  assert.equal(share.shortId, true);
  assert.equal(share.rewritten, true);
  assert.equal(share.resolveOrigin, CHIT402_API_ORIGIN);
  assert.equal(share.fetchUrl, null);

  const check = normalizeReceiptTarget(`https://chit402.com/check?id=${FULL}&x=1`);
  assert.equal(check.id, FULL);
  assert.equal(check.shortId, false);
  assert.equal(check.fetchUrl, receiptJsonUrlForId(CHIT402_API_ORIGIN, FULL));
  assert.equal(check.rewritten, true);

  const webReceipt = normalizeReceiptTarget(`https://www.chit402.com/receipt/${FULL}/?format=json`);
  assert.equal(webReceipt.fetchUrl, receiptJsonUrlForId(CHIT402_API_ORIGIN, FULL));
  assert.equal(webReceipt.rewritten, true);

  const api = normalizeReceiptTarget(`https://api.chit402.com/receipt/${FULL}?format=json`);
  assert.equal(api.id, FULL);
  assert.equal(api.fetchUrl, null);
  assert.equal(api.rewritten, false);

  const loopbackShare = normalizeReceiptTarget(`http://127.0.0.1:3456/check?id=${FULL}`);
  assert.equal(loopbackShare.fetchUrl, 'http://127.0.0.1:3456/receipt/' + FULL + '?format=json');
  assert.equal(loopbackShare.resolveOrigin, null);

  const bare = normalizeReceiptTarget(FULL);
  assert.equal(bare.kind, 'id');
  assert.equal(bare.fetchUrl, receiptJsonUrlForId(CHIT402_API_ORIGIN, FULL));

  const shortBare = normalizeReceiptTarget(SHORT);
  assert.equal(shortBare.shortId, true);
  assert.equal(shortBare.resolveOrigin, CHIT402_API_ORIGIN);

  const file = normalizeReceiptTarget('receipt.json');
  assert.equal(file.kind, 'other');
  assert.equal(file.id, null);
  assert.equal(file.rewritten, false);

  const evil = normalizeReceiptTarget(`https://evil.example/r/${SHORT}`);
  assert.equal(evil.kind, 'url');
  assert.equal(evil.id, null);
  assert.equal(evil.rewritten, false);
  assert.equal(evil.fetchUrl, null);
});

test('short-id redirects stay on the same origin and a full receipt path', () => {
  const probe = receiptProbeUrlForId(CHIT402_API_ORIGIN, SHORT);
  assert.equal(probe, `${CHIT402_API_ORIGIN}/receipt/${SHORT}`);
  assert.equal(fullReceiptIdFromRedirect(probe, `/receipt/${FULL}`), FULL);
  assert.equal(fullReceiptIdFromRedirect(probe, `${CHIT402_API_ORIGIN}/receipt/${FULL}?format=json`), FULL);
  assert.equal(fullReceiptIdFromRedirect(probe, `https://evil.example/receipt/${FULL}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, `http://api.chit402.com/receipt/${FULL}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, `/r/${SHORT}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, `/receipt/${SHORT}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, null), null);
  assert.equal(fullReceiptIdFromRedirect(probe, ''), null);
  assert.equal(fullReceiptIdFromRedirect('not-a-url', `/receipt/${FULL}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, 'https://user:pass@api.chit402.com/receipt/' + FULL), null);
  assert.equal(fullReceiptIdFromRedirect(probe, `/receipt/${OTHER_FULL}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, `/r/${FULL}`), null);
  assert.equal(fullReceiptIdFromRedirect(`http://127.0.0.1:4001/receipt/${SHORT}`, `http://127.0.0.1:9999/receipt/${FULL}`), null);
  assert.equal(fullReceiptIdFromRedirect(probe, `/receipt/xfuel-77976d36-2352-4ebe-8e3a-6b1c2a29b304`), 'xfuel-77976d36-2352-4ebe-8e3a-6b1c2a29b304');
  assert.equal(shortIdMatchesFullId(SHORT, FULL), true);
  assert.equal(shortIdMatchesFullId(SHORT, OTHER_FULL), false);
  assert.equal(shortIdMatchesFullId('XFUEL-77976D36', FULL), true);
  assert.equal(shortIdMatchesFullId('xfuel-77976d36', FULL), true);
});

test('USDC amounts and receipt facts format for humans', () => {
  assert.equal(formatUsdcAmount('2000'), '0.002 USDC');
  assert.equal(formatUsdcAmount('1000000'), '1 USDC');
  assert.equal(formatUsdcAmount(0), '0 USDC');
  assert.equal(formatUsdcAmount('01'), null);
  assert.equal(formatUsdcAmount('1.5'), null);
  assert.equal(formatUsdcAmount(-1), null);
  const facts = receiptFactsFromDocument(holderDoc({
    task_id: FULL,
    amount_settled: '2000',
    pay_to: PAYEE,
    chain: 'base',
    issued_at: '2026-10-17T18:28:00.000Z',
    payment: { ref: 'base:0xabc', asset: 'USDC' },
  }), verifiedVerdict());
  assert.equal(facts.receiptId, FULL);
  assert.equal(facts.amount, '0.002 USDC');
  assert.equal(facts.rail, 'Base');
  assert.equal(facts.payee, PAYEE);
  assert.equal(facts.issued, '2026-10-17');
  const unsigned = receiptFactsFromDocument({
    task_id: FULL,
    receipt_id: FULL,
    amount_settled: '2000',
  }, { ...verifiedVerdict(), receipt_id: null, result: 'invalid' });
  assert.equal(unsigned.receiptId, null);
  const sol = receiptFactsFromDocument(holderDoc({
    payment: { ref: 'solana:abc', gross_amount: '1500000', payee: 'SoLPayee111111111111111111111111111111111' },
    issued_at: '2026-10-17T18:28:00.000Z',
  }), verifiedVerdict());
  assert.equal(sol.amount, '1.5 USDC');
  assert.equal(sol.rail, 'Solana');
  assert.equal(receiptFactsFromDocument(null, verifiedVerdict()).amount, null);
  const outerOnly = receiptFactsFromDocument({
    amount: '999999',
    payee: '0xforged',
    network: 'solana',
    created_at: 1788628449,
    amount_settled: '2000',
    pay_to: PAYEE,
  }, verifiedVerdict());
  assert.equal(outerOnly.amount, null);
  assert.equal(outerOnly.payee, null);
  assert.equal(outerOnly.rail, null);
  assert.equal(outerOnly.issued, null);
});

test('human CLI lines keep the verdict token first and add a plain summary', () => {
  const verdict = verifiedVerdict({
    result: 'verified_public',
    scope: 'public',
    checks: {
      signature: 'pass',
      key_window: 'pass',
      payment_binding: 'pass',
      log_inclusion: 'pass',
      anchor: 'pass',
      shape: 'pass',
      payer: 'not_claimed',
    },
  });
  const lines = humanCliLines(verdict, savedPublicShell());
  assert.equal(lines[0], 'VERIFIED_PUBLIC');
  assert.equal(lines[0], humanVerdictLines(verdict)[0]);
  assert.equal(lines.includes(`Receipt: ${FULL}`), true);
  assert.equal(lines.some((line) => line.startsWith('Amount: 0.002 USDC')), true);
  assert.equal(lines.includes(`Payee: ${PAYEE}`), true);
  assert.equal(lines.includes('Issued: 2026-10-19'), true);
  assert.equal(lines.some((line) => line.startsWith('Checked:')), true);
  assert.equal(lines.some((line) => /payer not claimed/.test(line)), true);
  assert.equal(lines.join('\n').includes(EM), false);

  const failed = buildVerifyVerdict({
    version: '0.5.5',
    signatureValid: false,
    signatureChecked: true,
    errors: ['key untrusted'],
    historyChecked: true,
    historyOk: true,
    logInclusion: 'could_not_check',
    anchor: 'could_not_check',
  });
  const failedLines = humanCliLines(failed, { task_id: FULL, amount_gross: '2000' });
  assert.equal(failedLines[0], 'INVALID');
  assert.equal(failedLines.some((line) => line.startsWith('Amount:')), false);
  assert.equal(failedLines.some((line) => line.startsWith('Receipt:')), false);
  assert.equal(failedLines.some((line) => line.startsWith('Failed:')), true);
  assert.equal(failedLines.some((line) => /Not checked:.*failed/.test(line)), false);
  assert.equal(failedLines.join('\n').includes(EM), false);
  assert.equal(checkedSummaryLines(failed).some((line) => line.startsWith('Failed:')), true);
  assert.equal(checkedSummaryLines(failed).some((line) => line.includes('issuer signature failed')), false);
  assert.equal(humanSummaryLines(failed, { task_id: FULL }).some((line) => line.startsWith('Receipt:')), false);

  const unchecked = buildVerifyVerdict({ version: '0.5.5', absentReason: 'receipt_unavailable' });
  const uncheckedLines = humanCliLines(unchecked);
  assert.equal(uncheckedLines[0], 'COULD_NOT_CHECK');
  assert.equal(uncheckedLines.includes('The receipt could not be fetched.'), true);
  assert.equal(/invalid/i.test(uncheckedLines.join('\n')), false);
  assert.equal(humanSummaryLines(unchecked).some((line) => line.startsWith('Receipt:')), false);
  assert.equal(checkedSummaryLines(unchecked).some((line) => line.startsWith('Not checked:')), true);
  assert.equal(checkedSummaryLines(unchecked).some((line) => line.startsWith('Failed:')), false);
  assert.deepEqual(humanCliError('The receipt file could not be read.', 'Pass a local receipt.json file.'), [
    'The receipt file could not be read.',
    'Pass a local receipt.json file.',
  ]);
  assert.equal(checkedSummaryLines(unchecked).length > 0, true);
});

test('help names id, share, check, and receipt URL examples', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /chit402-verify <id \| url \| file\.json>/);
  assert.match(help.stdout, /https:\/\/www\.chit402\.com\/r\/chit-77976d36/);
  assert.match(help.stdout, /https:\/\/www\.chit402\.com\/check\?id=chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304/);
  assert.match(help.stdout, /https:\/\/api\.chit402\.com\/receipt\/chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304/);
  assert.equal(help.stdout.includes(EM), false);
});

test('CLI --json and exit codes stay locked for a missing file and an offline URL', () => {
  const missing = runCli(['no-such-receipt.json', '--json']);
  assert.equal(missing.status, 1);
  const missingBody = JSON.parse(missing.stdout);
  assert.equal(missingBody.exit_code, 1);
  assert.equal(missingBody.result, 'invalid');
  assert.equal(missingBody.reason, 'unreadable');
  assert.equal(Object.hasOwn(missingBody, 'checks'), true);

  const offline = runCli(['--offline', '--json', `https://www.chit402.com/r/${SHORT}`]);
  assert.equal(offline.status, 2);
  const offlineBody = JSON.parse(offline.stdout);
  assert.equal(offlineBody.exit_code, 2);
  assert.equal(offlineBody.reason, 'offline_url_input');
  assert.equal(offlineBody.result, 'could_not_check');

  const humanMissing = runCli(['no-such-receipt.json']);
  assert.equal(humanMissing.status, 1);
  assert.match(humanMissing.stderr, /Error reading receipt/);
  assert.equal(humanMissing.stderr.includes(EM), false);
});

test('a local json file still verifies offline as before, with a human summary', () => {
  const dir = tempDir('cli-human-');
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify({
    task_id: FULL,
    issuer_signature: { alg: 'ES256', kid: 'not-a-kid', jws: 'aaa.bbb.ccc' },
  }));
  const human = runCli([file, '--offline']);
  assert.equal(human.status === 1 || human.status === 2, true, human.stdout + human.stderr);
  assert.match(human.stdout, /^(INVALID|COULD_NOT_CHECK)\n/);
  assert.equal(human.stdout.includes(`Receipt: ${FULL}`), false);
  assert.equal(/Not checked:.*failed/.test(human.stdout), false);
  assert.equal(human.stdout.includes(EM), false);
  const json = runCli([`  ${file}  `, '--offline', '--json']);
  assert.equal(json.status, human.status);
  const body = JSON.parse(json.stdout);
  assert.equal(body.exit_code, json.status);
  assert.equal(typeof body.result, 'string');
  assert.equal(body.verifier.name, 'chit402-verify');
});

test('share and check URLs fetch the trusted API receipt, untrusted hosts do not rewrite', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), accept: init?.headers?.accept || init?.headers?.Accept || '' });
    if (String(url) === `${CHIT402_API_ORIGIN}/receipt/${SHORT}`) {
      return new Response(null, { status: 302, headers: { location: `/receipt/${FULL}` } });
    }
    if (String(url).startsWith(`${CHIT402_API_ORIGIN}/receipt/${FULL}`)) {
      return new Response(JSON.stringify({
        task_id: FULL,
        issuer_signature: { alg: 'ES256', kid: 'not-a-kid', jws: 'aaa.bbb.ccc' },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const byShare = await checkReceiptInput(`https://www.chit402.com/r/${SHORT}`, { publicInput: true });
    const byCheck = await checkReceiptInput(`https://www.chit402.com/check?id=${FULL}`, { publicInput: true });
    const byReceipt = await checkReceiptInput(`https://www.chit402.com/receipt/${FULL}?format=json`, { publicInput: true });
    assert.equal(byShare.report, 'lines');
    assert.equal(byCheck.verdict.result, byShare.verdict.result);
    assert.equal(byReceipt.verdict.result, byShare.verdict.result);
    assert.equal(calls.some((call) => call.url === `${CHIT402_API_ORIGIN}/receipt/${SHORT}`), true);
    assert.equal(calls.some((call) => call.url.startsWith(`${CHIT402_API_ORIGIN}/receipt/${FULL}`)), true);
    assert.equal(calls.some((call) => call.url.includes('www.chit402.com')), false);

    calls.length = 0;
    const evil = await checkReceiptInput(`https://evil.example/r/${SHORT}`, { publicInput: true });
    assert.equal(calls.length, 0);
    assert.equal(evil.verdict.result, 'could_not_check');
    assert.equal(evil.verdict.exit_code, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test('a short-id redirect to another host is refused', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url) === `${CHIT402_API_ORIGIN}/receipt/${SHORT}`) {
      return new Response(null, { status: 302, headers: { location: `https://evil.example/receipt/${FULL}` } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const outcome = await checkReceiptInput(SHORT, { publicInput: true });
    assert.equal(outcome.verdict.result, 'could_not_check');
    assert.equal(outcome.verdict.exit_code, 2);
    assert.equal(outcome.verdict.reason, 'receipt_unavailable');
  } finally {
    globalThis.fetch = original;
  }
});

test('malformed encodings, empty check ids, and unused ports stay rejected', () => {
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/r/%E0%A4%A'), null);
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/check?id='), null);
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/check?id=%20'), null);
  assert.equal(normalizeReceiptTarget('https://www.chit402.com/check?id=').rewritten, false);
  assert.equal(normalizeReceiptTarget('http://www.chit402.com/r/' + SHORT).rewritten, false);
  assert.equal(normalizeReceiptTarget('https://api.chit402.com:443/receipt/' + FULL).id, FULL);
  assert.equal(fullReceiptIdFromRedirect(receiptProbeUrlForId(CHIT402_API_ORIGIN, SHORT), 'http://[::1'), null);
  const issued = receiptFactsFromDocument(holderDoc({ issued_at: 'not-a-date', chain: 'eip155:8453' }), verifiedVerdict());
  assert.equal(issued.issued, 'not-a-date');
  assert.equal(issued.rail, 'Base');
  assert.equal(receiptIdFromKnownTarget('https://www.chit402.com/check?id=%2536'), null);
  assert.equal(receiptIdFromKnownTarget(`https://www.chit402.com/check?id=${FULL}&id=${OTHER_FULL}`), null);
  assert.equal(normalizeReceiptTarget(`https://www.chit402.com/check?id=${FULL}&id=${FULL}`).rewritten, false);
  assert.equal(formatUsdcAmount('1000001'), '1.000001 USDC');
  assert.deepEqual(humanCliError('Could not read\u2014file', null), ['Could not read. file']);
});

test('loopback receipt URLs still fetch the given origin', async () => {
  const server = createServer((req, res) => {
    if ((req.url || '').startsWith(`/receipt/${FULL}`)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        task_id: FULL,
        issuer_signature: { alg: 'ES256', kid: 'not-a-kid', jws: 'aaa.bbb.ccc' },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const outcome = await checkReceiptInput(`http://127.0.0.1:${port}/receipt/${FULL}`);
    assert.equal(outcome.report, 'lines');
    assert.equal(outcome.lines[0] === 'INVALID' || outcome.lines[0] === 'COULD_NOT_CHECK', true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('verified display uses signed claims and drops forged outer fields and escape bytes', () => {
  const forgedPayee = '0xforged\u001b[31mRED\u202Eevil';
  const shell = savedPublicShell();
  shell.amount = '999999999';
  shell.payee = forgedPayee;
  shell.network = 'solana';
  shell.created_at = '1999-01-01T00:00:00.000Z';
  const publicVerdict = verifiedVerdict({
    result: 'verified_public',
    scope: 'public',
    receipt_id: LEGACY,
    checks: {
      signature: 'pass',
      key_window: 'pass',
      payment_binding: 'pass',
      log_inclusion: 'pass',
      anchor: 'pass',
      shape: 'pass',
      payer: 'not_claimed',
    },
  });
  const publicLines = humanCliLines(publicVerdict, shell);
  const publicText = publicLines.join('\n');
  assert.equal(publicLines[0], 'VERIFIED_PUBLIC');
  assert.equal(publicText.includes('999999999'), false);
  assert.equal(publicText.includes('0xforged'), false);
  assert.equal(publicText.includes('1999-01-01'), false);
  assert.equal(publicText.includes('on Solana'), false);
  assert.equal(hasRawControlOrEscape(publicText), false);
  assert.equal(publicLines.includes(`Payee: ${PAYEE}`), true);
  assert.equal(publicLines.some((line) => line.startsWith('Amount: 0.002 USDC')), true);
  assert.equal(publicLines.includes('Issued: 2026-10-19'), true);

  const holderVerdict = verifiedVerdict({ receipt_id: FULL });
  const holder = holderDoc({
    amount_settled: '2000',
    pay_to: `0xabc\u001b]0;title\u0007\u2066hid`,
    chain: 'base',
    issued_at: '2026-10-17T18:28:00.000Z',
    payment: { ref: 'base:0xabc', asset: 'USDC' },
  }, {
    amount: '888888',
    payee: forgedPayee,
    network: 'solana',
    created_at: '1999-01-01',
  });
  const holderLines = humanCliLines(holderVerdict, holder);
  const holderText = holderLines.join('\n');
  assert.equal(holderLines[0], 'VERIFIED');
  assert.equal(holderText.includes('888888'), false);
  assert.equal(holderText.includes('0xforged'), false);
  assert.equal(holderText.includes('1999-01-01'), false);
  assert.equal(hasRawControlOrEscape(holderText), false);
  assert.equal(holderLines.includes('Payee: 0xabchid'), true);
  assert.equal(sanitizePrinted('ok\u001b[31mred\u202E'), 'okred');

  const dir = tempDir('cli-human-forge-');
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(shell));
  const cliRun = runCli([file, '--offline']);
  assert.equal(cliRun.status, 0, cliRun.stdout + cliRun.stderr);
  assert.equal(cliRun.stdout.startsWith('VERIFIED_PUBLIC\n'), true);
  assert.equal(cliRun.stdout.includes('999999999'), false);
  assert.equal(cliRun.stdout.includes('0xforged'), false);
  assert.equal(cliRun.stdout.includes('1999-01-01'), false);
  assert.equal(hasRawControlOrEscape(cliRun.stdout), false);
  assert.equal(cliRun.stdout.includes(`Payee: ${PAYEE}`), true);
});

test('a short-id redirect to a different 8-hex prefix is refused', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url) === `${CHIT402_API_ORIGIN}/receipt/${SHORT}`) {
      return new Response(null, {
        status: 302,
        headers: { location: `/receipt/${OTHER_FULL}` },
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    const outcome = await checkReceiptInput(`https://www.chit402.com/receipt/${SHORT}`, { publicInput: true });
    assert.equal(outcome.verdict.result, 'could_not_check');
    assert.equal(outcome.verdict.exit_code, 2);
    assert.equal(outcome.verdict.reason, 'receipt_unavailable');
    assert.equal(calls.some((url) => url.includes(OTHER_FULL)), false);
  } finally {
    globalThis.fetch = original;
  }
});

test('payment ref without a network field still names the rail', () => {
  const facts = receiptFactsFromDocument(holderDoc({
    payment: { ref: 'base:0xabc', settled_amount: '2000', payee: PAYEE, asset: 'USDC' },
    issued_at: '2026-10-17T18:28:00.000Z',
  }), verifiedVerdict());
  assert.equal(facts.rail, 'Base');
  assert.equal(facts.amount, '0.002 USDC');
});

test('epoch-seconds created_at is ignored and signed numeric issued_at scales to the ISO date', () => {
  const seconds = 1788628449;
  const expected = new Date(seconds * 1000).toISOString().slice(0, 10);
  assert.equal(expected.startsWith('1970'), false);
  const facts = receiptFactsFromDocument(holderDoc({
    issued_at: seconds,
    amount_settled: '2000',
    pay_to: PAYEE,
    chain: 'base',
  }, { created_at: 1 }), verifiedVerdict());
  assert.equal(facts.issued, expected);
  assert.equal(facts.issued === '1970-01-01', false);
  const unsigned = receiptFactsFromDocument({ created_at: seconds }, verifiedVerdict());
  assert.equal(unsigned.issued, null);
});

test('could_not_check fallback hint is printed when no retry line is present', () => {
  const unchecked = buildVerifyVerdict({ version: '0.5.5', absentReason: 'issuer_history_unavailable' });
  const lines = humanCliLines(unchecked);
  assert.equal(lines[0], 'COULD_NOT_CHECK');
  assert.equal(lines.includes('Try the check again after the missing piece is available.'), true);
});

test('INVALID with a receipt id does not print the Receipt line', () => {
  const failed = {
    ...buildVerifyVerdict({
      version: '0.5.5',
      receiptId: FULL,
      displayId: FULL,
      signatureValid: false,
      signatureChecked: true,
      errors: ['key untrusted'],
      historyChecked: true,
      historyOk: true,
      logInclusion: 'could_not_check',
      anchor: 'could_not_check',
    }),
    receipt_id: FULL,
    result: 'invalid',
  };
  assert.equal(failed.receipt_id, FULL);
  const lines = humanCliLines(failed, holderDoc({ amount_settled: '2000', pay_to: PAYEE }));
  assert.equal(lines[0], 'INVALID');
  assert.equal(lines.some((line) => line.startsWith('Receipt:')), false);
});

test('a non-USDC asset is not labeled USDC', () => {
  const facts = receiptFactsFromDocument(holderDoc({
    asset: 'SOL',
    amount_settled: 2000,
    pay_to: 'SoLPayee111111111111111111111111111111111',
    chain: 'solana',
    issued_at: '2026-10-17T18:28:00.000Z',
  }), verifiedVerdict());
  assert.equal(facts.amount, '2000 SOL');
  assert.equal(facts.asset, 'SOL');
  assert.equal(String(facts.amount).includes('USDC'), false);
  assert.equal(formatReceiptAmount(2000, 'SOL'), '2000 SOL');
  assert.equal(formatReceiptAmount('2000', USDC), '0.002 USDC');
  const lines = humanCliLines(verifiedVerdict(), holderDoc({
    asset: 'SOL',
    amount_settled: 2000,
    pay_to: 'SoLPayee111111111111111111111111111111111',
  }));
  assert.equal(lines.some((line) => line.includes('USDC')), false);
  assert.equal(lines.includes('Amount: 2000 SOL'), true);
});

test('a Solana USDC mint is printed as a six-decimal USDC amount', () => {
  const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const facts = receiptFactsFromDocument(holderDoc({
    payment: {
      asset: mint,
      settled_amount: '2000',
      payee: 'SoLPayee111111111111111111111111111111111',
      ref: 'solana:abc',
    },
    issued_at: '2026-10-17T18:28:00.000Z',
  }), verifiedVerdict());
  assert.equal(facts.amount, '0.002 USDC');
  assert.equal(facts.asset, 'USDC');
  assert.equal(facts.rail, 'Solana');
  assert.equal(formatReceiptAmount('2000', mint), '0.002 USDC');
  assert.equal(formatReceiptAmount('2000', mint.toLowerCase()), `2000 ${mint.toLowerCase()}`);
  assert.equal(formatReceiptAmount('2000', 'Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr'), '0.002 USDC');
  const unknownMint = 'So11111111111111111111111111111111111111112';
  const unknown = receiptFactsFromDocument(holderDoc({
    payment: {
      asset: unknownMint,
      settled_amount: '2000',
      payee: 'SoLPayee111111111111111111111111111111111',
      ref: 'solana:abc',
    },
  }), verifiedVerdict());
  assert.equal(unknown.amount, `2000 ${unknownMint}`);
  assert.equal(unknown.asset, unknownMint);
  assert.equal(String(unknown.amount).includes('USDC'), false);
});

test('a holder verdict prints only issuer JWS claims when a public attestation disagrees', () => {
  const shell = savedPublicShell();
  const holder = holderDoc({
    amount_settled: '5000000',
    pay_to: '0xabc',
    chain: 'solana',
    issued_at: '2026-10-17T18:28:00.000Z',
    payment: { ref: 'solana:abc', asset: 'USDC', settled_amount: '5000000', payee: '0xabc' },
  }, {
    public_attestation: shell.public_attestation,
  });
  const lines = humanCliLines(verifiedVerdict({ receipt_id: FULL }), holder);
  assert.equal(lines[0], 'VERIFIED');
  assert.equal(lines.includes('Amount: 5 USDC on Solana'), true);
  assert.equal(lines.includes('Payee: 0xabc'), true);
  assert.equal(lines.includes('Issued: 2026-10-17'), true);
  assert.equal(lines.some((line) => line.includes('0.002 USDC')), false);
  assert.equal(lines.includes(`Payee: ${PAYEE}`), false);
  assert.equal(lines.includes('Issued: 2026-10-19'), false);
  assert.equal(lines.some((line) => line.includes('on Base')), false);
});

test('a public verdict prints only public attestation claims when an issuer JWS disagrees', () => {
  const shell = savedPublicShell();
  shell.issuer_signature = {
    alg: 'ES256',
    jws: holderJws({
      amount_settled: '5000000',
      pay_to: '0xabc',
      chain: 'solana',
      issued_at: '2026-10-17T18:28:00.000Z',
      payment: { ref: 'solana:abc', asset: 'USDC', settled_amount: '5000000', payee: '0xabc' },
    }),
  };
  const verdict = verifiedVerdict({
    result: 'verified_public',
    scope: 'public',
    receipt_id: LEGACY,
    checks: {
      signature: 'pass',
      key_window: 'pass',
      payment_binding: 'pass',
      log_inclusion: 'pass',
      anchor: 'pass',
      shape: 'pass',
      payer: 'not_claimed',
    },
  });
  const lines = humanCliLines(verdict, shell);
  assert.equal(lines[0], 'VERIFIED_PUBLIC');
  assert.equal(lines.includes('Amount: 0.002 USDC on Base'), true);
  assert.equal(lines.includes(`Payee: ${PAYEE}`), true);
  assert.equal(lines.includes('Issued: 2026-10-19'), true);
  assert.equal(lines.includes('Amount: 5 USDC on Solana'), false);
  assert.equal(lines.includes('Payee: 0xabc'), false);
  assert.equal(lines.includes('Issued: 2026-10-17'), false);
});

test('CLI --offline refuses a bare receipt id and a padded share URL', () => {
  const bare = runCli(['--offline', '--json', SHORT]);
  assert.equal(bare.status, 2);
  const bareBody = JSON.parse(bare.stdout);
  assert.equal(bareBody.exit_code, 2);
  assert.equal(bareBody.reason, 'offline_url_input');
  assert.equal(bareBody.result, 'could_not_check');

  const full = runCli(['--offline', '--json', FULL]);
  assert.equal(full.status, 2);
  assert.equal(JSON.parse(full.stdout).reason, 'offline_url_input');

  const paddedUrl = runCli(['--offline', '--json', `  https://www.chit402.com/r/${SHORT}  `]);
  assert.equal(paddedUrl.status, 2);
  assert.equal(JSON.parse(paddedUrl.stdout).reason, 'offline_url_input');
});

test('CLI prints Amount, Payee, and Issued for a passing saved public receipt', () => {
  const dir = tempDir('cli-human-pass-');
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify(savedPublicShell()));
  const human = runCli([`  ${file}  `, '--offline']);
  assert.equal(human.status, 0, human.stdout + human.stderr);
  assert.equal(human.stdout.startsWith('VERIFIED_PUBLIC\n'), true);
  assert.equal(human.stdout.includes('Amount:'), true);
  assert.equal(human.stdout.includes('Payee:'), true);
  assert.equal(human.stdout.includes('Issued:'), true);
  assert.equal(human.stdout.includes(`Payee: ${PAYEE}`), true);
  assert.equal(human.stdout.includes('Amount: 0.002 USDC'), true);
  assert.equal(human.stdout.includes('Issued: 2026-10-19'), true);
});

test('a whitespace-padded local receipt works with companion flags', () => {
  const dir = tempDir('cli-human-pad-');
  const file = join(dir, 'receipt.json');
  writeFileSync(file, JSON.stringify({
    task_id: FULL,
    issuer_signature: { alg: 'ES256', kid: 'not-a-kid', jws: 'aaa.bbb.ccc' },
  }));
  const run = runCli([`  ${file}  `, '--offline', '--json']);
  assert.equal(run.status === 1 || run.status === 2, true, run.stdout + run.stderr);
  const body = JSON.parse(run.stdout);
  assert.equal(body.exit_code, run.status);
  assert.equal(typeof body.result, 'string');
});
