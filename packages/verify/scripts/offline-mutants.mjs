/**
 * One mutant per offline gate. Deleting the gate must fail test/offline.test.mjs.
 * Sources are restored, then the package is rebuilt, whether a mutant dies or not.
 *
 *   node scripts/offline-mutants.mjs
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mutants = JSON.parse(readFileSync(path.join(root, 'scripts', 'offline-mutants.json'), 'utf8'));

function sha(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function tsc() {
  return spawnSync(process.execPath, [
    path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p', path.join(root, 'tsconfig.json'),
    '--pretty', 'false',
    '--incremental',
  ], { cwd: root, encoding: 'utf8' });
}

function offlineTests() {
  return spawnSync(process.execPath, [
    '--test',
    '--test-concurrency=1',
    '--test-force-exit',
    '--test-timeout=8000',
    path.join(root, 'test', 'offline.test.mjs'),
  ], { cwd: root, encoding: 'utf8', timeout: 30000 });
}

const originals = new Map();
for (const row of mutants) {
  const full = path.join(root, row.file);
  if (!originals.has(full)) originals.set(full, { text: readFileSync(full, 'utf8'), sha: sha(full) });
  const hits = originals.get(full).text.split(row.find).length - 1;
  if (hits !== 1) {
    console.error(`${row.id}: ${row.find} occurs ${hits} times in ${row.file}`);
    process.exit(1);
  }
}

const baseline = offlineTests();
if (baseline.status !== 0) {
  console.error(baseline.stdout);
  console.error(baseline.stderr);
  console.error('offline tests failed before any mutant');
  process.exit(baseline.status || 1);
}

const survivors = [];
try {
  for (const row of mutants) {
    const full = path.join(root, row.file);
    const source = originals.get(full).text;
    writeFileSync(full, source.replace(row.find, 'void 0;'));
    const compiled = tsc();
    if (compiled.status !== 0) {
      survivors.push(`${row.id}: compile failed\n${compiled.stdout}\n${compiled.stderr}`);
    } else {
      const run = offlineTests();
      if (run.status === 0) survivors.push(`${row.id}: tests still passed`);
      else process.stdout.write(`${row.id}: killed\n`);
    }
    writeFileSync(full, source);
  }
} finally {
  for (const [full, saved] of originals) writeFileSync(full, saved.text);
  const rebuilt = tsc();
  if (rebuilt.status !== 0) {
    console.error(rebuilt.stdout);
    console.error(rebuilt.stderr);
    process.exit(rebuilt.status || 1);
  }
  for (const [full, saved] of originals) {
    if (sha(full) !== saved.sha) {
      console.error(`restore mismatch: ${full}`);
      process.exit(1);
    }
  }
}

if (survivors.length) {
  console.error(survivors.join('\n'));
  process.exit(1);
}
console.log(`${mutants.length} mutants killed`);
