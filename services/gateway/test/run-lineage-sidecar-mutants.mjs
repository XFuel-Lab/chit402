#!/usr/bin/env node
/**
 * Local mutation runner for the gateway lineage sidecar tests.
 *
 *   node services/gateway/test/run-lineage-sidecar-mutants.mjs
 *
 * The suite must pass first. Each mutant is a literal find/replace that must
 * occur once. A mutant whose suite fails on an assertion is killed. A suite
 * that still passes survived. A timeout or a non-assertion failure counts as
 * survived. The tree is restored after every mutant. The run fails unless the
 * killed share of applied mutants is at least the configured gate.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const root = join(HERE, '../../..');
const spec = JSON.parse(readFileSync(join(HERE, 'lineage-sidecar-mutants.json'), 'utf8'));
const originals = new Map();
const timeoutMs = Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : 30000;
const gate = Number(spec.gate) > 0 ? Number(spec.gate) : 90;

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
  const edits = Array.isArray(mutant.edits) ? mutant.edits : [mutant];
  const pending = [];
  for (const edit of edits) {
    const abs = join(root, edit.file);
    const text = originals.get(abs) ?? readFileSync(abs, 'utf8');
    if (text.split(edit.find).length - 1 !== 1) return false;
    const next = text.replace(edit.find, edit.replace);
    if (next === text) return false;
    pending.push([abs, text, next]);
    originals.set(abs, originals.get(abs) ?? text);
  }
  for (const [abs, , next] of pending) writeFileSync(abs, next);
  return pending.length > 0;
}

function run() {
  return new Promise((resolveRun) => {
    const child = spawn(spec.test[0], spec.test.slice(1), {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'test', HUB_CATALOG_OFFLINE: 'true' },
    });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ ok: code === 0 && !timedOut, timedOut, out });
    });
  });
}

const baseline = await run();
if (!baseline.ok) {
  process.stderr.write('lineage sidecar suite failed before mutants\n');
  process.stderr.write(baseline.out);
  process.exit(1);
}

let killed = 0;
let survived = 0;
let missed = 0;
const rows = [];
for (const mutant of spec.mutants) {
  const files = [...new Set((mutant.edits || [mutant]).map((edit) => join(root, edit.file)))];
  const before = new Map(files.map((abs) => [abs, sha256(abs)]));
  if (!applyMutant(mutant)) {
    missed += 1;
    rows.push({ id: mutant.id, result: 'NOT_APPLIED' });
    process.stdout.write(`NOT_APPLIED ${mutant.id}\n`);
    continue;
  }
  const tested = await run();
  restoreAll();
  if (files.some((abs) => sha256(abs) !== before.get(abs))) {
    process.stderr.write(`restore failed ${mutant.id}\n`);
    process.exit(1);
  }
  if (tested.ok) {
    survived += 1;
    rows.push({ id: mutant.id, result: 'SURVIVED' });
    process.stdout.write(`SURVIVED ${mutant.id}\n`);
  } else if (tested.timedOut || !/AssertionError|ERR_ASSERTION/.test(tested.out)) {
    survived += 1;
    rows.push({ id: mutant.id, result: tested.timedOut ? 'TIMEOUT' : 'HOLLOW' });
    process.stdout.write(`${tested.timedOut ? 'TIMEOUT' : 'HOLLOW'} ${mutant.id}\n`);
  } else {
    killed += 1;
    rows.push({ id: mutant.id, result: 'KILLED' });
    process.stdout.write(`KILLED ${mutant.id}\n`);
  }
}

const applied = killed + survived;
const score = applied === 0 ? 0 : (killed / applied) * 100;
process.stdout.write(`killed ${killed} survived ${survived} not_applied ${missed} score ${score.toFixed(1)}%\n`);
process.stdout.write(`${JSON.stringify(rows)}\n`);
if (missed > 0 || score < gate) process.exit(1);
