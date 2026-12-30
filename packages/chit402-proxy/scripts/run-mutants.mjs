#!/usr/bin/env node
/**
 * Mutation runner for chit402-proxy.
 * A mutant is killed only when a test fails with ERR_ASSERTION.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, '..');
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const only = new Set((opt('--only', '') || '').split(',').filter(Boolean));
const timeoutMs = Number(opt('--timeout-sec', '90')) * 1000;
const listPath = resolve(opt('--list', join(HERE, 'mutants.json')));
const spec = JSON.parse(readFileSync(listPath, 'utf8'));
const mutants = spec.mutants.filter((mutant) => only.size === 0 || only.has(mutant.id));
const originals = new Map();

function restoreAll() {
  for (const [abs, text] of originals) writeFileSync(abs, text);
  originals.clear();
}

let child = null;
process.on('exit', () => { restoreAll(); });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (child && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
    }
    restoreAll();
    process.exit(130);
  });
}

function sha256(abs) {
  return createHash('sha256').update(readFileSync(abs)).digest('hex');
}

function applyMutant(mutant) {
  const abs = join(PKG, mutant.file);
  const text = readFileSync(abs, 'utf8');
  const want = mutant.nth || 1;
  let seen = 0;
  let at = 0;
  while (at <= text.length) {
    const found = text.indexOf(mutant.find, at);
    if (found < 0) return false;
    seen += 1;
    if (seen === want) {
      const next = text.slice(0, found) + mutant.replace + text.slice(found + mutant.find.length);
      if (next === text) return false;
      originals.set(abs, text);
      writeFileSync(abs, next);
      return true;
    }
    at = found + mutant.find.length;
  }
  return false;
}

function runSuite() {
  const tmp = mkdtempSync(join(tmpdir(), 'chit402-proxy-mut-'));
  return new Promise((resolveRun) => {
    let out = '';
    let settled = false;
    let timedOut = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child = null;
      rmSync(tmp, { recursive: true, force: true });
      resolveRun({ result, out });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }, timeoutMs);
    try {
      child = spawn(process.execPath, ['scripts/run-tests.mjs'], {
        cwd: PKG,
        env: { ...process.env, TMPDIR: tmp },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      restoreAll();
      finish({ kind: 'ERROR', out: err?.message || 'spawn_error' });
      return;
    }
    const cap = (chunk) => {
      out += chunk;
      if (out.length > 1_000_000) out = out.slice(-500_000);
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    child.on('error', (err) => {
      restoreAll();
      finish({ kind: 'ERROR', out: out + (err?.message || 'spawn_error') });
    });
    child.on('close', (code) => {
      setImmediate(() => {
        if (timedOut) {
          finish({ kind: 'TIMEOUT', out });
          return;
        }
        if (code === 0) {
          finish({ kind: 'PASS', out });
          return;
        }
        const assertion = /code:\s*['"]ERR_ASSERTION['"]/.test(out);
        finish({ kind: assertion ? 'KILLED' : 'ERROR', out });
      });
    });
  });
}

const touched = [...new Set(mutants.map((mutant) => mutant.file))];
const before = Object.fromEntries(touched.map((file) => [file, sha256(join(PKG, file))]));

const baseline = await runSuite();
process.stdout.write(`BASELINE\t${baseline.result.kind}\n`);
if (baseline.result.kind !== 'PASS') {
  process.stderr.write(baseline.result.out.slice(-4000));
  process.exit(3);
}

const tally = {};
const survived = [];
for (const mutant of mutants) {
  let result;
  try {
    if (!applyMutant(mutant)) result = { kind: 'NOT_APPLIED' };
    else result = (await runSuite()).result;
  } finally {
    restoreAll();
  }
  tally[result.kind] = (tally[result.kind] || 0) + 1;
  if (result.kind === 'PASS') survived.push(mutant.id);
  process.stdout.write(`MUT\t${mutant.id}\t${result.kind}\t${mutant.note || ''}\n`);
}

const dirty = touched.filter((file) => sha256(join(PKG, file)) !== before[file]);
const equivalents = new Set((spec.equivalents || []).map((item) => item.id));
const killed = tally.KILLED || 0;
const survivedCount = tally.PASS || 0;
const equivalentSurvivors = survived.filter((id) => equivalents.has(id));
const nonEqSurvivors = survived.filter((id) => !equivalents.has(id));
const denom = mutants.length - equivalentSurvivors.length;
const score = denom === 0 ? 0 : killed / denom;
process.stdout.write(`TALLY\t${JSON.stringify(tally)}\tRESTORED\t${dirty.length ? `NO: ${dirty.join(',')}` : 'yes'}\n`);
process.stdout.write(`SURVIVED\t${survived.join(',') || 'none'}\n`);
process.stdout.write(`SCORE\t${killed}/${denom}\t${(score * 100).toFixed(1)}%\n`);

if (dirty.length) process.exit(4);
if (tally.NOT_APPLIED || tally.ERROR || tally.TIMEOUT) process.exit(1);
if (nonEqSurvivors.length && score < 0.9) process.exit(1);
if (score < 0.9) process.exit(1);
process.exit(0);
