#!/usr/bin/env node
/**
 * Live book label mutation check.
 * A mutant is killed only when a named test fails with ERR_ASSERTION.
 *
 * From the repo root:
 *   node apps/web/scripts/mutate-live-what-bought.mjs
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const file = resolve(webRoot, 'src/lib/sampleTreasury.mjs');
const pristineDir = mkdtempSync(resolve(tmpdir(), 'live-what-bought-pristine-'));
const pristine = resolve(pristineDir, 'sampleTreasury.mjs');
copyFileSync(file, pristine);
const original = readFileSync(pristine, 'utf8');

const mutant = {
  find: 'if (modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)) return modelText;',
  replace: 'if (false && modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)) return modelText;',
};

function restore() {
  writeFileSync(file, original);
}

try {
  if (!original.includes(mutant.find)) {
    throw new Error('mutant target missing');
  }
  writeFileSync(file, original.replace(mutant.find, mutant.replace));
  const result = spawnSync(process.execPath, ['--test', 'test/sampleTreasury.test.mjs'], {
    cwd: webRoot,
    encoding: 'utf8',
    timeout: 60000,
  });
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  const assertion = output.includes('ERR_ASSERTION');
  const failed = result.status !== 0;
  if (failed && assertion) {
    console.log('killed drop hub prefix when model already starts with hub/ :: ERR_ASSERTION');
    console.log('score 1/1');
    process.exitCode = 0;
  } else {
    console.log(`survived drop hub prefix when model already starts with hub/ status=${result.status} assertion=${assertion}`);
    process.exitCode = 1;
  }
} finally {
  restore();
  rmSync(pristineDir, { recursive: true, force: true });
  if (readFileSync(file, 'utf8') !== original) {
    throw new Error('failed to restore sampleTreasury.mjs');
  }
}
