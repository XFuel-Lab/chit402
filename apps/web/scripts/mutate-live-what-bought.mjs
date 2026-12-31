#!/usr/bin/env node
/**
 * Live book label mutation check.
 * A mutant is killed only when a named test fails with ERR_ASSERTION.
 * Syntax failures and crashes are not kills.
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

const mutants = [
  {
    name: 'drop hub prefix when model already starts with hub/',
    find: 'if (modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)) return modelText;',
    replace: 'if (false && modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)) return modelText;',
  },
  {
    name: 'M2 drop toLowerCase on the model',
    find: 'if (modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)) return modelText;',
    replace: 'if (modelText.startsWith(`${hubText.toLowerCase()}/`)) return modelText;',
  },
  {
    name: 'M3 drop the slash from the hub prefix',
    find: 'modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)',
    replace: 'modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}`)',
  },
  {
    name: 'M4 use includes instead of startsWith',
    find: 'modelText.toLowerCase().startsWith(`${hubText.toLowerCase()}/`)',
    replace: 'modelText.toLowerCase().includes(`${hubText.toLowerCase()}/`)',
  },
  {
    name: 'skip trim on hub and model',
    find: "return value == null ? '' : String(value).trim();",
    replace: "return value == null ? '' : String(value);",
  },
  {
    name: 'keep both words when hub equals model',
    find: 'if (modelText.toLowerCase() === hubText.toLowerCase()) return modelText;',
    replace: 'if (false && modelText.toLowerCase() === hubText.toLowerCase()) return modelText;',
  },
];

function restore() {
  writeFileSync(file, original);
}

function killingTest(output) {
  const text = String(output || '');
  const tap = text.match(/^not ok \d+ - (.+)$/m);
  if (tap) return tap[1].trim();
  const spec = text.match(/^✖ (.+?)(?: \([\d.]+ms\))?$/m);
  return spec ? spec[1].trim() : null;
}

function nodeCheck() {
  const result = spawnSync(process.execPath, ['--check', file], {
    cwd: webRoot,
    encoding: 'utf8',
    timeout: 15000,
  });
  return result.status === 0;
}

let killed = 0;
try {
  for (const mutant of mutants) {
    restore();
    if (!original.includes(mutant.find)) {
      throw new Error(`mutant target missing: ${mutant.name}`);
    }
    const next = original.replace(mutant.find, mutant.replace);
    if (next === original) {
      throw new Error(`mutant did not change the file: ${mutant.name}`);
    }
    writeFileSync(file, next);
    if (!nodeCheck()) {
      console.log(`survived ${mutant.name} :: node --check failed`);
      process.exitCode = 1;
      continue;
    }
    const result = spawnSync(process.execPath, ['--test', 'test/sampleTreasury.test.mjs'], {
      cwd: webRoot,
      encoding: 'utf8',
      timeout: 60000,
    });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    const assertion = output.includes('ERR_ASSERTION');
    const testName = killingTest(output);
    const failed = result.status !== 0;
    if (failed && assertion && testName) {
      killed += 1;
      console.log(`killed ${mutant.name} :: ${testName}`);
    } else {
      console.log(`survived ${mutant.name} status=${result.status} assertion=${assertion} test=${testName || 'none'}`);
      process.exitCode = 1;
    }
  }
  console.log(`score ${killed}/${mutants.length}`);
  if (killed !== mutants.length) process.exitCode = 1;
} finally {
  restore();
  rmSync(pristineDir, { recursive: true, force: true });
  if (readFileSync(file, 'utf8') !== original) {
    throw new Error('failed to restore sampleTreasury.mjs');
  }
}
