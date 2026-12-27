/**
 * Unsigned outer fields on a receipt shell carried in a lineage bundle.
 * The signed attestation decides them, as it does for a shell checked alone.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadBundledIssuerHistory } from '../dist/issuer-history.js';
import { evaluateLineage, lineageExitCode } from '../dist/lineage-rows.js';
import { tempDir } from './tmp-dirs.mjs';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const harness = pathToFileURL(fileURLToPath(new URL('./offline-net-harness.mjs', import.meta.url))).href;
const dir = tempDir('chit402-outer-shell-');
const history = loadBundledIssuerHistory().document;

const TAMPERED = {
  amount_settled: '1',
  payment_tx: `0x${'ab'.repeat(32)}`,
  pay_to: `0x${'cd'.repeat(20)}`,
  amount_gross: '999999',
  issued_at: '2020-01-01T00:00:00.000Z',
};

function publicShell() {
  const tape = JSON.parse(readFileSync(new URL('./corpus/tapes/public.json', import.meta.url), 'utf8'));
  const key = 'GET https://api.chit402.com/receipt/xfuel-3155b7d8-4315-44bc-bfdc-bf6b78ff2d15?format=json';
  return JSON.parse(tape.entries[key].body);
}

function bundleOf(shell) {
  const hash = publicShell().inclusion.leaf_hash;
  return {
    schema: 'x402.lineage_bundle.v1',
    bundle_version: 1,
    root_receipt_hash: hash,
    exported_at: '2026-12-26T00:00:00Z',
    receipts: [{ receipt_hash: hash, receipt: shell }],
    edges: [],
    opaque_nodes: [],
  };
}

function save(name, value) {
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

/** The harness stubs every network call, so an online run cannot leave the machine. */
function runCli(args) {
  const env = { ...process.env, CHIT402_NET_TRACE: path.join(dir, 'trace.jsonl') };
  delete env.NODE_TEST_CONTEXT;
  delete env.CHIT402_STUB_HISTORY;
  const got = spawnSync(process.execPath, ['--import', harness, cli, ...args], { encoding: 'utf8', env, timeout: 60000 });
  return { status: got.status, stdout: got.stdout || '', stderr: got.stderr || '' };
}

for (const [field, value] of Object.entries(TAMPERED)) {
  test(`a tampered outer ${field} in a lineage bundle is claim_mismatch, offline and online`, async () => {
    const shell = publicShell();
    assert.notEqual(shell[field], undefined, `the fixture carries ${field}`);
    assert.notEqual(shell[field], value);
    const doc = bundleOf({ ...shell, [field]: value });
    for (const offline of [true, false]) {
      const report = await evaluateLineage({ bundle: doc, history, offline });
      assert.equal(lineageExitCode(report), 1, JSON.stringify(report));
      assert.equal(report.reason, 'claim_mismatch');
    }
    const file = save(`bundle-${field}.json`, doc);
    for (const flags of [['--offline'], []]) {
      const got = runCli(['--lineage', file, '--json', ...flags]);
      assert.equal(got.status, 1, got.stdout + got.stderr);
      assert.equal(JSON.parse(got.stdout).lineage.reason, 'claim_mismatch');
    }
    const alone = runCli([save(`shell-${field}.json`, { ...shell, [field]: value }), '--offline', '--json']);
    assert.equal(alone.status, 1, alone.stdout + alone.stderr);
    assert.equal(JSON.parse(alone.stdout).reason, 'claim_mismatch', 'the same result as the shell on its own');
  });
}

test('an honest bundle still passes, offline and online', async () => {
  const doc = bundleOf(publicShell());
  for (const offline of [true, false]) {
    const report = await evaluateLineage({ bundle: doc, history, offline });
    assert.equal(lineageExitCode(report), 0, JSON.stringify(report));
    assert.equal(report.result, 'verified');
  }
  const file = save('honest-bundle.json', doc);
  for (const flags of [['--offline'], []]) {
    const got = runCli(['--lineage', file, ...flags]);
    assert.equal(got.status, 0, got.stdout + got.stderr);
    assert.match(got.stdout, /^Lineage: verified$/m);
  }
});

test('absent outer fields are not a mismatch', async () => {
  const shell = publicShell();
  for (const field of Object.keys(TAMPERED)) delete shell[field];
  const report = await evaluateLineage({ bundle: bundleOf(shell), history, offline: true });
  assert.equal(report.result, 'verified', JSON.stringify(report));
});

test('a failed receipt file beside a good bundle exits 1 and never prints "Lineage: verified"', () => {
  const bundleFile = save('paired-bundle.json', bundleOf(publicShell()));
  for (const [field, value] of Object.entries(TAMPERED)) {
    const receipt = save(`paired-${field}.json`, { ...publicShell(), [field]: value });
    for (const flags of [['--offline'], []]) {
      const got = runCli([receipt, '--lineage', bundleFile, ...flags]);
      assert.equal(got.status, 1, got.stdout + got.stderr);
      assert.doesNotMatch(got.stdout, /Lineage: verified/);
      assert.match(got.stdout, /^INVALID/);
      assert.match(got.stdout, /The receipt file beside it does not\./);
    }
  }
  const json = runCli([save('paired-json.json', { ...publicShell(), pay_to: TAMPERED.pay_to }), '--lineage', bundleFile, '--offline', '--json']);
  assert.equal(json.status, 1);
  const body = JSON.parse(json.stdout);
  assert.equal(body.result, 'invalid');
  assert.equal(body.reason, 'claim_mismatch');
});

test('a good receipt file beside a good bundle keeps the lineage lines', () => {
  const got = runCli([
    save('paired-good.json', publicShell()), '--lineage', save('paired-good-bundle.json', bundleOf(publicShell())), '--offline',
  ]);
  assert.notEqual(got.status, 1, got.stdout + got.stderr);
  assert.match(got.stdout, /^Lineage: verified$/m);
});
