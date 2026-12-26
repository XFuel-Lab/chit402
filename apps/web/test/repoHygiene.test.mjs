/**
 * Repo hygiene and README polish. Offline path and copy invariants.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const EM = '\u2014';
const DEFENSIVE = /not a router|not a model shop|not a GPU shop|not a smart router|not a router shop/i;
const TRY_ID = 'chit-77976d36-2352-4ebe-8e3a-6b1c2a29b304';

function read(rel) {
  return readFileSync(join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');
}

test('dead root scratch files are gone', () => {
  for (const rel of ['.ci-trigger', 'docker-compose.yml', 'tailwind.config.js', 'postcss.config.js']) {
    assert.equal(existsSync(join(repoRoot, rel)), false, rel);
  }
});

test('misplaced root files moved only where the live tree can follow', () => {
  assert.equal(existsSync(join(repoRoot, 'partner-hooks.js')), false);
  assert.equal(existsSync(join(repoRoot, 'core-layer/partner-hooks.js')), true);
  assert.equal(existsSync(join(repoRoot, 'canary-baseline.json')), false);
  assert.equal(existsSync(join(repoRoot, 'scripts/dev/canary-baseline.json')), true);
  assert.match(read('core-layer/test/ai-listener.test.js'), /loadCJSModule\('\.\.\/partner-hooks\.js'\)/);
});

test('prod deploy examples stay at repo root', () => {
  assert.equal(existsSync(join(repoRoot, 'ecosystem.config.js')), true);
  assert.equal(existsSync(join(repoRoot, '.env.deploy.example')), true);
  assert.equal(existsSync(join(repoRoot, 'services/gateway/ecosystem.config.cjs')), true);
});

test('README.md is human-first, with two doors and no em dashes', () => {
  const src = read('README.md');
  assert.equal(src.includes(EM), false);
  assert.equal(DEFENSIVE.test(src), false);
  assert.equal(src.includes('A receipt for everyone, and a book for business.'), true);
  assert.equal(src.includes('/book'), true);
  assert.equal(src.includes('/check'), true);
  assert.equal(src.includes(`npx chit402-verify ${TRY_ID}`), true);
  assert.equal(src.includes('Accountant Pack'), true);
  assert.equal(src.includes('apps/web'), true);
  assert.equal(src.includes('services/gateway'), true);
  assert.equal(src.includes('packages/verify'), true);
  assert.equal(src.includes('Apache License 2.0'), true);
  assert.equal(src.includes('Chit402 by XFuel Lab LLC'), true);
  assert.equal(/revolutionary|game-changing|billions|trustless/i.test(src), false);
});
