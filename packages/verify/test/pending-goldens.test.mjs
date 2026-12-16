/**
 * Flag-off pending bodies, captured from unmodified main before the
 * pending-statement reader. Existing cases are byte-identical; new cases
 * appended. The bare compact JWS file records what published verifiers
 * print; the reader changes that case in a later assertion.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const dir = fileURLToPath(new URL('./fixtures/pending-goldens/', import.meta.url));

function run(file, json) {
  const args = [cli, file];
  if (json) args.push('--json');
  return spawnSync(process.execPath, args, {
    encoding: 'utf8',
    timeout: 20000,
    env: {
      ...process.env,
      BASE_RPC_URL: 'http://127.0.0.1:9/',
      SOLANA_RPC_URL: 'http://127.0.0.1:9/',
    },
  });
}

function pin(name, file) {
  const human = run(file, false);
  const json = run(file, true);
  assert.equal(String(human.status), readFileSync(`${dir}${name}.human.status`, 'utf8'));
  assert.equal(human.stdout, readFileSync(`${dir}${name}.human.stdout`, 'utf8'));
  assert.equal(human.stderr, readFileSync(`${dir}${name}.human.stderr`, 'utf8'));
  assert.equal(String(json.status), readFileSync(`${dir}${name}.json.status`, 'utf8'));
  // Only verifier.version. A payload version field stays part of the pin.
  const dropVersion = (text) => String(text).replace(
    /("verifier"\s*:\s*\{[^}]*"version"\s*:\s*)"0\.5\.[^"]*"/,
    '$1"0.0.0"',
  );
  assert.equal(dropVersion(json.stdout), dropVersion(readFileSync(`${dir}${name}.json.stdout`, 'utf8')));
  assert.equal(json.stderr, readFileSync(`${dir}${name}.json.stderr`, 'utf8'));
}

test('flag-off 202 hold body stays the public-shell could-not-check', () => {
  pin('hold-202', `${dir}hold-202.json`);
});

test('flag-off public pending body stays the public-shell could-not-check', () => {
  pin('public-pending', `${dir}public-pending.json`);
});

test('bare compact JWS capture from unmodified main is exit 1 Error reading receipt', () => {
  assert.equal(readFileSync(`${dir}bare-jws.human.status`, 'utf8'), '1');
  assert.match(readFileSync(`${dir}bare-jws.human.stderr`, 'utf8'), /Error reading receipt/);
  assert.equal(readFileSync(`${dir}bare-jws.json.status`, 'utf8'), '1');
});
