/**
 * Offline mutant check for the text refusal scan.
 * Restores sources on exit, Ctrl-C, and SIGTERM, then checks file hashes.
 *
 *   node scripts/text-refusal-mutants.mjs
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const listPath = fileURLToPath(new URL('./text-refusal-mutants.json', import.meta.url));
const mutants = JSON.parse(readFileSync(listPath, 'utf8'));
const TIMEOUT_MS = 180000;
const files = [...new Set(mutants.map((row) => row.file))];
const original = new Map(files.map((file) => [file, readFileSync(new URL(`../${file}`, import.meta.url))]));
const hashes = new Map([...original].map(([file, bytes]) => [file, createHash('sha256').update(bytes).digest('hex')]));

function restore() {
  for (const [file, bytes] of original) writeFileSync(new URL(`../${file}`, import.meta.url), bytes);
}

function hashesMatch() {
  return files.every((file) => {
    const now = createHash('sha256').update(readFileSync(new URL(`../${file}`, import.meta.url))).digest('hex');
    return now === hashes.get(file);
  });
}

async function onSignal(signal) {
  restore();
  if (!hashesMatch()) {
    console.error(`restore failed after ${signal}`);
    process.exit(1);
  }
  process.exit(signal === 'SIGINT' ? 130 : 143);
}

process.on('SIGINT', (signal) => { void onSignal(signal); });
process.on('SIGTERM', (signal) => { void onSignal(signal); });
process.on('exit', () => { restore(); });

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, CHIT402_HERMETIC: '1' },
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.on('close', (code, killed) => {
      clearTimeout(timer);
      resolve(code == null ? 1 : code);
    });
  });
}

async function testsPass(filesToRun) {
  const built = await run(['./node_modules/typescript/bin/tsc', '--pretty', 'false']);
  if (built !== 0) return false;
  const tested = await run(['--test', '--test-concurrency=1', ...filesToRun]);
  return tested === 0;
}

const baselineFiles = [...new Set(mutants.flatMap((row) => row.tests))];
if (!await testsPass(baselineFiles)) {
  restore();
  console.error('baseline failed');
  process.exit(1);
}

const results = [];
for (const mutant of mutants) {
  restore();
  const abs = new URL(`../${mutant.file}`, import.meta.url);
  const text = readFileSync(abs, 'utf8');
  const count = text.split(mutant.find).length - 1;
  if (count !== 1) {
    results.push({ name: mutant.name, result: 'survived', detail: `find matched ${count}` });
    console.log(`${mutant.name} survived (find matched ${count})`);
    continue;
  }
  writeFileSync(abs, text.replace(mutant.find, mutant.replace));
  const passed = await testsPass(mutant.tests);
  const result = passed ? 'survived' : 'killed';
  results.push({ name: mutant.name, result });
  console.log(`${mutant.name} ${result}`);
}

restore();
if (!hashesMatch()) {
  console.error('file hashes did not match after restore');
  process.exit(1);
}
const out = { killed: results.filter((row) => row.result === 'killed').map((row) => row.name), survived: results.filter((row) => row.result === 'survived') };
console.log(JSON.stringify(out, null, 2));
writeFileSync('/tmp/text-refusal-mutants-result.json', JSON.stringify(out, null, 2));
process.exit(out.survived.length === 0 ? 0 : 1);
