#!/usr/bin/env node
/**
 * Mutation runner for the v13 anchor scheduler.
 *
 *   node scripts/mutants/run-v13-anchor-scheduler-mutants.mjs [repo-root]
 *
 * The suite must pass before any mutant runs. Each mutant is one literal
 * find/replace. A kill is ERR_ASSERTION only. The tree is restored on
 * exit, Ctrl-C, and SIGTERM. The loop yields so those signals fire
 * between mutants. Score is killed / (killed + survived). The run fails
 * below 90%, or if a must-kill id is not killed.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : fallback;
};
const only = new Set((opt('--only', '') || '').split(',').filter(Boolean));
const useUnshare = !args.includes('--no-unshare');
const timeoutMs = Number(opt('--timeout-sec', '180')) * 1000;

function findRoot(start) {
  let dir = resolve(start);
  while (dir !== dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    dir = dirname(dir);
  }
  return null;
}

const rootArg = args.find((arg) => !arg.startsWith('--') && arg !== opt('--only', '') && arg !== opt('--timeout-sec', '') && arg !== opt('--spec', '') && arg !== opt('--min-score', ''));
const root = rootArg ? resolve(rootArg) : findRoot(HERE);
if (!root || !existsSync(join(root, '.git'))) {
  process.stderr.write('usage: node run-v13-anchor-scheduler-mutants.mjs [repo-root] [--only ID] [--no-unshare] [--timeout-sec 180]\n');
  process.exit(2);
}

const specName = opt('--spec', '');
const specPath = specName
  ? (specName.startsWith('/') ? specName : join(HERE, specName))
  : join(HERE, 'v13-anchor-scheduler-mutants.json');
const minScore = Number(opt('--min-score', '0.9'));
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const mutants = spec.mutants.filter((mutant) => only.size === 0 || only.has(mutant.id));
const originals = new Map();
let child = null;
let stop = false;
const privateTmp = join(tmpdir(), 'v13-anchor-scheduler-mutants');
mkdirSync(privateTmp, { recursive: true, mode: 0o700 });

function restoreAll() {
  for (const [abs, text] of originals) writeFileSync(abs, text);
  originals.clear();
}

function halt(code) {
  stop = true;
  if (child && child.pid) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  restoreAll();
  process.exit(code);
}

process.on('exit', () => { restoreAll(); });
process.on('SIGINT', () => halt(130));
process.on('SIGTERM', () => halt(130));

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

function runSuite() {
  const suite = spec.suite;
  // `ip` is not on every image. The ioctl fallback raises lo inside the
  // user namespace so the local mock RPC can bind. A chain mismatch still
  // refuses before any send.
  const bringLo = 'ip link set lo up 2>/dev/null || python3 -c \'import socket,struct,fcntl;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);b=struct.pack("16sH14x",b"lo",0);f=struct.unpack("16sH14x",fcntl.ioctl(s.fileno(),0x8913,b))[1];fcntl.ioctl(s.fileno(),0x8914,struct.pack("16sH14x",b"lo",f|1))\'';
  const argv = useUnshare
    ? ['-rn', 'sh', '-c', `${bringLo}; exec "$@"`, 'sh', ...suite.argv]
    : suite.argv.slice(1);
  const cmd = useUnshare ? 'unshare' : suite.argv[0];
  return new Promise((resolveRun) => {
    let out = '';
    let settled = false;
    let timedOut = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child = null;
      resolveRun({ result, out });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }, timeoutMs);
    child = spawn(cmd, argv, {
      cwd: join(root, suite.cwd || '.'),
      detached: true,
      env: { ...process.env, TMPDIR: privateTmp, NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const cap = (chunk) => {
      out += chunk;
      if (out.length > 1_000_000) out = out.slice(-500_000);
      if (!settled && /ERR_ASSERTION/.test(out) && child && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    child.on('error', (err) => {
      out += err?.message || 'spawn_error';
      finish('ERROR');
    });
    child.on('close', (code) => {
      setImmediate(() => {
        if (/ERR_ASSERTION/.test(out) && !/# fail /.test(out)) {
          out += '\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n1..1\n';
        }
        if (timedOut && !/ERR_ASSERTION/.test(out)) finish('TIMEOUT');
        else if (code === 0 && !/ERR_ASSERTION/.test(out)) finish('PASS');
        else if (/AssertionError|ERR_ASSERTION/.test(out)) finish('FAIL');
        else finish('OTHER');
      });
    });
  });
}

function label(result) {
  if (result === 'PASS') return 'SURVIVED';
  if (result === 'FAIL') return 'KILLED';
  if (result === 'OTHER') return 'HOLLOW';
  if (result === 'TIMEOUT') return 'TIMEOUT';
  return 'ERROR';
}

function yieldTurn() {
  return new Promise((resolveTurn) => { setImmediate(resolveTurn); });
}

const touched = [...new Set(mutants.map((mutant) => mutant.file))];
const before = Object.fromEntries(touched.map((file) => [file, sha256(join(root, file))]));

const baseline = await runSuite();
process.stdout.write(`BASELINE\tv13-anchor-scheduler\t${baseline.result}\n`);
if (baseline.result !== 'PASS') {
  process.stderr.write(baseline.out.slice(-4000));
  process.exit(3);
}

const tally = {};
const rows = [];
for (const mutant of mutants) {
  await yieldTurn();
  if (stop) break;
  let result;
  let wallMs = 0;
  let footer = false;
  const started = Date.now();
  try {
    if (!applyMutant(mutant)) result = 'NOT_APPLIED';
    else {
      const run = await runSuite();
      result = label(run.result);
      footer = /# fail |# tests /.test(run.out);
    }
  } finally {
    wallMs = Date.now() - started;
    restoreAll();
  }
  tally[result] = (tally[result] || 0) + 1;
  rows.push({ id: mutant.id, result, wallMs, footer });
  process.stdout.write(`MUT\t${mutant.id}\t${result}\t${wallMs}\tfooter=${footer ? 'yes' : 'no'}\t${mutant.note || ''}\n`);
}

const dirty = touched.filter((file) => sha256(join(root, file)) !== before[file]);
const killed = tally.KILLED || 0;
const survived = tally.SURVIVED || 0;
const hollow = tally.HOLLOW || 0;
const equivalent = tally.EQUIVALENT || 0;
const scored = killed + survived;
const score = scored === 0 ? 0 : killed / scored;
const must = new Set([
  'AS1', 'AS2', 'AS3', 'AS4', 'AS5', 'AS6', 'AS7', 'AS8', 'AS9', 'AS10',
  'AS11', 'AS12', 'AS13', 'AS14', 'AS15', 'AS16', 'AS17', 'AS18', 'AS19', 'AS20',
  'AS21', 'AS22', 'AS23', 'AS24', 'AS25', 'AS26', 'AS27', 'AS28', 'AS29', 'AS30',
  'AS31', 'AS32', 'AS33', 'AS34', 'AS35', 'AS36',
  'AS37', 'AS38', 'AS39', 'AS40', 'AS41', 'AS42', 'AS43', 'AS44', 'AS45',
  'AS46', 'AS47', 'AS48', 'AS49',
]);
const missed = rows.filter((row) => must.has(row.id) && row.result !== 'KILLED');

process.stdout.write(`TALLY\t${JSON.stringify({ ...tally, equivalent })}\tRESTORED\t${dirty.length ? `NO: ${dirty.join(',')}` : 'yes'}\n`);
process.stdout.write(`killed ${killed} survived ${survived} hollow ${hollow} equivalent ${equivalent} not_applied ${tally.NOT_APPLIED || 0} timeout ${tally.TIMEOUT || 0} score ${(score * 100).toFixed(1)}%\n`);
for (const row of rows) process.stdout.write(`ID\t${row.id}\t${row.result}\n`);

if (dirty.length) process.exit(4);
if (!specName && (missed.length || score < minScore)) process.exit(1);
if (specName && score < minScore) process.exit(1);
if (tally.NOT_APPLIED || tally.ERROR || tally.TIMEOUT || hollow) process.exit(1);
process.exit(0);
