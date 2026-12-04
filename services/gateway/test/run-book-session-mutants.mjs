#!/usr/bin/env node
/**
 * Mutation runner for the PR-A book-session tests.
 *
 *   node services/gateway/test/run-book-session-mutants.mjs
 *
 * Each mutant is a literal find/replace that must occur once. The suite must
 * pass first. A mutant whose suite fails on an assertion is killed. A suite
 * that still passes survived. A non-assertion failure is hollow and counts as
 * survived. The run fails unless every mutant is killed and none are missed.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, '../../..');
const spec = JSON.parse(readFileSync(join(HERE, 'book-session-mutants.json'), 'utf8'));
const originals = new Map();

function restoreAll() {
  for (const [abs, text] of originals) writeFileSync(abs, text);
  originals.clear();
}

process.on('exit', () => { restoreAll(); });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { restoreAll(); process.exit(130); });
}

function sha256(abs) {
  return createHash('sha256').update(readFileSync(abs)).digest('hex');
}

function applyMutant(mutant) {
  const abs = join(root, mutant.file);
  const text = readFileSync(abs, 'utf8');
  if (text.split(mutant.find).length - 1 !== 1) return false;
  const next = text.replace(mutant.find, mutant.replace);
  if (next === text) return false;
  originals.set(abs, text);
  writeFileSync(abs, next);
  return true;
}

function run() {
  return new Promise((resolveRun) => {
    const child = spawn(spec.test[0], spec.test.slice(1), {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 120000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ ok: code === 0, out });
    });
  });
}

const baseline = await run();
if (!baseline.ok) {
  process.stderr.write('book-session suite failed before mutants\n');
  process.stderr.write(baseline.out);
  process.exit(1);
}

let killed = 0;
let survived = 0;
let hollow = 0;
let missed = 0;
const rows = [];
for (const mutant of spec.mutants) {
  const abs = join(root, mutant.file);
  const before = sha256(abs);
  if (!applyMutant(mutant)) {
    missed += 1;
    rows.push({ id: mutant.id, result: 'NOT_APPLIED' });
    process.stdout.write(`NOT_APPLIED ${mutant.id}\n`);
    continue;
  }
  const tested = await run();
  restoreAll();
  if (sha256(abs) !== before) {
    process.stderr.write(`restore failed ${mutant.id}\n`);
    process.exit(1);
  }
  if (tested.ok) {
    survived += 1;
    rows.push({ id: mutant.id, result: 'SURVIVED' });
    process.stdout.write(`SURVIVED ${mutant.id}\n`);
  } else if (!/AssertionError|ERR_ASSERTION/.test(tested.out)) {
    hollow += 1;
    survived += 1;
    rows.push({ id: mutant.id, result: 'HOLLOW' });
    process.stdout.write(`HOLLOW ${mutant.id}\n`);
    process.stderr.write(tested.out.slice(-2000));
  } else {
    killed += 1;
    rows.push({ id: mutant.id, result: 'KILLED' });
    process.stdout.write(`KILLED ${mutant.id}\n`);
  }
}

process.stdout.write(`killed ${killed} survived ${survived} hollow ${hollow} not_applied ${missed}\n`);
process.stdout.write(`${JSON.stringify(rows)}\n`);
if (missed > 0 || survived > 0 || killed !== spec.mutants.length) process.exit(1);
