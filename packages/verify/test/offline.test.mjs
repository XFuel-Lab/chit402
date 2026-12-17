/**
 * --offline opens no socket. Each gated call site has a test that fails when
 * that gate is removed. The CLI cases run under a preload that counts
 * fetch, http, https, sockets, tls and dns, and never calls the real ones.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fetchBaseAnchorTransaction } from '../dist/anchor-witness.js';
import { fetchBaseTransactionReceipt } from '../dist/base-payer.js';
import { checkReceiptInput, freshPublicLog } from '../dist/check-input.js';
import { fetchNoRedirect } from '../dist/fetch-guard.js';
import { checkReceiptIssuerHistory, resolveIssuerHistory } from '../dist/issuer-history.js';
import { loadIssuerJwks, verifyNullifier } from '../dist/index.js';
import { clearOfflineSites, isOffline, offlineSites, setOffline } from '../dist/offline.js';
import { verifyPublishedPreimages } from '../dist/preimage.js';
import { verifyPublicBasePayment } from '../dist/public-payment.js';
import { jsonRpc } from '../dist/rpc-deadline.js';
import { fetchSolanaTransaction } from '../dist/solana-payer.js';
import { verifyV13Document } from '../dist/v13/verify.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'dist', 'cli.js');
const harness = fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url));
const fixture = (name) => fileURLToPath(new URL(`./offline-data/${name}`, import.meta.url));
const v11 = fileURLToPath(new URL('./fixtures/issuer-history-050/cli-v11.json', import.meta.url));
const prelog = fileURLToPath(new URL('./fixtures/public/chit-43c98110-prelog-shell.json', import.meta.url));
const holder = JSON.parse(readFileSync(fixture('v13-holder.json'), 'utf8'));
const RECEIPT_ID = 'chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15';
const TX = `0x${'ab'.repeat(32)}`;
const LOOPBACK = 'http://127.0.0.1:9';

function runCli(args, { stubHistory = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-offline-'));
  const trace = path.join(dir, 'trace.jsonl');
  writeFileSync(trace, '');
  const env = { ...process.env, CHIT402_NET_TRACE: trace };
  delete env.NODE_TEST_CONTEXT;
  delete env.CHIT402_HERMETIC;
  if (stubHistory) env.CHIT402_STUB_HISTORY = '1';
  else delete env.CHIT402_STUB_HISTORY;
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, cli, ...args], {
    encoding: 'utf8',
    env,
    timeout: 20000,
  });
  const calls = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { status: run.status, stdout: run.stdout, stderr: run.stderr, error: run.error, calls };
}

async function expectSite(site, run) {
  clearOfflineSites();
  setOffline(true);
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response('stub', { status: 599 });
  };
  try {
    await run();
  } catch {
    // The gate throws. A caller that does not catch it still never opens a socket.
  } finally {
    globalThis.fetch = prev;
    const sites = [...offlineSites()];
    setOffline(false);
    assert.equal(calls.length, 0, `${site} called fetch ${calls.join(' ')}`);
    assert.equal(sites[0], site, `${site} gate missing, saw ${sites.join(',') || 'no site'}`);
  }
}

test('CLI --offline makes no network call for each receipt class', () => {
  const cases = [
    ['v11 legacy', v11],
    ['public attestation', fixture('public-attestation.json')],
    ['v13 holder', fixture('v13-holder.json')],
    ['pending statement', fixture('pending-statement.json')],
    ['refusal', fixture('refusal.json')],
  ];
  for (const [name, file] of cases) {
    const run = runCli(['--offline', '--json', file]);
    assert.equal(run.error, undefined, name);
    assert.equal(run.calls.length, 0, `${name} calls: ${JSON.stringify(run.calls)} status=${run.status} stderr=${run.stderr}`);
    assert.ok(run.status === 0 || run.status === 1 || run.status === 2, `${name} exit ${run.status}`);
  }
});

test('an http URL with --offline exits 2 and does not fetch', () => {
  const run = runCli(['--offline', '--json', 'https://api.chit402.com/receipt/chit-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15']);
  assert.equal(run.status, 2);
  assert.equal(run.calls.length, 0);
  const body = JSON.parse(run.stdout);
  assert.equal(body.reason, 'offline_url_input');
  assert.equal(body.result, 'could_not_check');
  assert.equal(body.exit_code, 2);
});

test('help names --offline', () => {
  const run = runCli(['--help']);
  assert.equal(run.status, 0);
  assert.match(run.stdout, /--offline/);
  assert.equal(run.calls.length, 0);
});

test('without --offline the stubbed live history fetch still happens', () => {
  const run = runCli(['--json', fixture('v13-holder.json')], { stubHistory: true });
  assert.equal(run.error, undefined, run.stderr);
  const history = run.calls.filter((call) => String(call.detail).includes('/.well-known/issuer-history.json'));
  assert.ok(history.length >= 1, `calls: ${JSON.stringify(run.calls)} status=${run.status} stderr=${run.stderr}`);
});

function runLibrary(entry, mode) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chit402-offline-lib-'));
  const trace = path.join(dir, 'trace.jsonl');
  const reportPath = path.join(dir, 'report.json');
  writeFileSync(trace, '');
  const script = fileURLToPath(new URL('./offline-library-entries.mjs', import.meta.url));
  const env = { ...process.env, CHIT402_NET_TRACE: trace, CHIT402_OFFLINE_REPORT: reportPath };
  delete env.NODE_TEST_CONTEXT;
  delete env.CHIT402_HERMETIC;
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(harness).href, script, entry, mode], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(run.status, 0, `${entry} ${mode} status=${run.status} stderr=${run.stderr} stdout=${run.stdout}`);
  return JSON.parse(readFileSync(reportPath, 'utf8'));
}

function libraryEntry(entry) {
  setOffline(false);
  const offline = runLibrary(entry, 'offline');
  const solo = runLibrary(entry, 'solo');
  const pair = runLibrary(entry, 'pair');
  assert.equal(offline.calls, 0, `${entry} offline calls ${JSON.stringify(offline)}`);
  assert.ok(solo.calls >= 1, `${entry} online made no network attempt ${JSON.stringify(solo)}`);
  assert.equal(pair.calls, solo.calls, `${entry} overlap count offline=${offline.calls} solo=${solo.calls} pair=${pair.calls}`);
  assert.deepEqual(pair.result, solo.result, `${entry} online result diverged`);
  assert.equal(isOffline(), false);
  return { offline, solo, pair };
}

test('checkReceiptInput offline is the call, not the CLI pin', () => {
  const report = libraryEntry('checkReceiptInput');
  assert.equal(report.solo.result.exit_code, 2);
  assert.equal(report.solo.result.reason, 'receipt_unavailable');
  assert.equal(report.offline.result.reason, 'receipt_unavailable');
});

test('verifyNullifier offline is the call, not the CLI pin', () => {
  const report = libraryEntry('verifyNullifier');
  assert.equal(report.solo.result.verified, false);
  assert.equal(report.offline.result.verified, false);
  assert.match(report.offline.result.reason, /offline:nullifier/);
  assert.doesNotMatch(report.solo.result.reason, /offline:nullifier/);
});

test('loadIssuerJwks offline is the call, not the CLI pin', () => {
  const report = libraryEntry('loadIssuerJwks');
  assert.ok(report.solo.result.errors.some((error) => error.includes('jwks_fetch_failed')), JSON.stringify(report.solo));
  assert.ok(report.offline.result.errors.some((error) => error.includes('offline:jwks')), JSON.stringify(report.offline));
});

test('verifyReceipt offline is the call, not the CLI pin', () => {
  const report = libraryEntry('verifyReceipt');
  assert.equal(report.solo.result.payer_checked, false);
  assert.ok(report.solo.result.payer_reason, JSON.stringify(report.solo));
  assert.match(String(report.offline.result.payer_reason), /offline|rpc_network|unchecked/i);
});

test('an offline call does not make a concurrent call offline', async () => {
  setOffline(false);
  const offlineCalls = [];
  const onlineCalls = [];
  let offlineSettled = false;
  let onlineSawOffline = null;
  const offline = verifyV13Document(holder, {
    offline: true,
    fetchImpl: async (input) => {
      offlineCalls.push(String(input));
      return new Response('no', { status: 599 });
    },
  }).finally(() => {
    offlineSettled = true;
  });
  const online = verifyV13Document(holder, {
    fetchImpl: async (input) => {
      onlineSawOffline = isOffline();
      assert.equal(offlineSettled, false);
      onlineCalls.push(String(input));
      return new Response('no', { status: 599 });
    },
  });
  await Promise.all([offline, online]);
  assert.equal(offlineCalls.length, 0);
  assert.ok(onlineCalls.length >= 1, `online calls: ${onlineCalls.join(' ')}`);
  assert.equal(onlineSawOffline, false);
  assert.equal(isOffline(), false);
});

test('fetchNoRedirect is called when offline is off', async () => {
  setOffline(false);
  let n = 0;
  const res = await fetchNoRedirect('https://example.invalid/offline-off', {}, async () => {
    n += 1;
    return new Response('ok', { status: 200 });
  });
  assert.equal(n, 1);
  assert.equal(res.status, 200);
  assert.equal(isOffline(), false);
});

test('fetchNoRedirect gate', async () => {
  await expectSite('fetchNoRedirect', async () => {
    await assert.rejects(() => fetchNoRedirect('https://api.chit402.com/.well-known/issuer-history.json', {}, async () => {
      throw new Error('fetched');
    }));
  });
});

test('jsonRpc gate', async () => {
  await expectSite('jsonRpc', async () => {
    await assert.rejects(() => jsonRpc(LOOPBACK, 'eth_chainId', []));
  });
});

test('base-payer gate', async () => {
  await expectSite('base-payer', async () => {
    await fetchBaseTransactionReceipt(TX, LOOPBACK);
  });
});

test('solana-payer gate', async () => {
  await expectSite('solana-payer', async () => {
    await fetchSolanaTransaction('sig', LOOPBACK);
  });
});

test('anchor-rpc gate', async () => {
  await expectSite('anchor-rpc', async () => {
    await fetchBaseAnchorTransaction(TX, LOOPBACK, 50);
  });
});

test('jwks gate', async () => {
  await expectSite('jwks', async () => {
    await loadIssuerJwks(
      { verification: { jwks_uri: 'https://api.chit402.com/.well-known/jwks.json' } },
      { fetchJwks: true, offline: true },
    );
  });
  assert.equal(isOffline(), false);
});

test('issuer-history gate', async () => {
  await expectSite('issuer-history', async () => {
    await checkReceiptIssuerHistory({}, {
      fetchHistory: true,
      historyUrl: 'https://api.chit402.com/.well-known/issuer-history.json',
    });
  });
});

test('issuer-history-live gate', async () => {
  await expectSite('issuer-history-live', async () => {
    await resolveIssuerHistory({
      receipt: { verify_url: 'https://api.chit402.com/receipt/x' },
    });
  });
});

test('fetchLive gate', async () => {
  let n = 0;
  await expectSite('fetchLive', async () => {
    await verifyV13Document(holder, {
      offline: true,
      fetchImpl: async () => {
        n += 1;
        return new Response('no', { status: 599 });
      },
    });
  });
  assert.equal(n, 0);
  assert.equal(isOffline(), false);
});

test('log-proof gate', async () => {
  await expectSite('log-proof', async () => {
    await freshPublicLog({
      verify_url: 'https://api.chit402.com/receipt/x',
      task_id: RECEIPT_ID,
    }, null);
  });
});

test('log-shell gate', async () => {
  await expectSite('log-shell', async () => {
    await checkReceiptInput(prelog, { offline: true });
  });
  assert.equal(isOffline(), false);
});

test('receipt-fetch gate', async () => {
  let outcome;
  await expectSite('receipt-fetch', async () => {
    outcome = await checkReceiptInput(RECEIPT_ID, { offline: true });
  });
  assert.equal(outcome.verdict.exit_code, 2);
  assert.equal(outcome.verdict.reason, 'receipt_unavailable');
  assert.equal(outcome.verdict.result, 'could_not_check');
  assert.equal(isOffline(), false);
});

test('preimage gate', async () => {
  let n = 0;
  await expectSite('preimage', async () => {
    await verifyPublishedPreimages({
      preimages: {
        fields: {
          note: { url: 'https://api.chit402.com/preimages/note.json' },
        },
      },
    }, {
      fetchImpl: async () => {
        n += 1;
        return new Response('{}', { status: 200 });
      },
    });
  });
  assert.equal(n, 0);
});

test('public-payment gate', async () => {
  await expectSite('public-payment', async () => {
    await verifyPublicBasePayment({
      ref: `base:${TX}`,
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      payee: '0x23f713411c30BBd9A989c9cbC22EB0b55F7f7334',
      settledAmount: '1',
      rpcUrl: LOOPBACK,
    });
  });
});

test('nullifier gate', async () => {
  await expectSite('nullifier', async () => {
    // A removed gate constructs a provider. Race so that attempt cannot stall the test.
    await Promise.race([
      verifyNullifier(
        { proof: { nullifier: TX } },
        { offline: true, rpcUrl: LOOPBACK },
      ),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]);
  });
  assert.equal(isOffline(), false);
});
