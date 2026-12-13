import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('./run-mutants.mjs', import.meta.url));

test('a suite that fails to spawn is ERROR and the mutated file is restored', () => {
  const ran = spawnSync(process.execPath, [runner, '--self-check'], { encoding: 'utf8' });
  const out = `${ran.stdout || ''}${ran.stderr || ''}`;
  assert.equal(ran.status, 0, out);
  const reSpawn = /^MUT\tself_spawn\tERROR\t/m;
  assert.ok(reSpawn.test(out), out);
  const reExit = /^MUT\tself_exit\tRESTORED\t/m;
  assert.ok(reExit.test(out), out);
  const reKilled = /^MUT\tself_spawn\tKILLED\t/m;
  assert.equal(reKilled.test(out), false);
});

function runListed(dir, listName) {
  return spawnSync(process.execPath, [
    runner,
    dir,
    '--list',
    join(dir, listName),
    '--no-unshare',
    '--timeout-sec',
    '30',
  ], { encoding: 'utf8' });
}

test('a compile error is COMPILE_FAIL and a real test failure names the killer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mut-class-'));
  try {
    const init = spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' });
    assert.equal(init.status, 0, init.stderr);
    writeFileSync(join(dir, 'src.txt'), 'alpha\n');
    writeFileSync(join(dir, 'compile.json'), JSON.stringify({
      suites: {
        anchor: {
          cwd: '.',
          argv: ['sh', '-c', 'if grep -q beta src.txt; then echo "Compiler run failed"; echo "Error (6275): missing source"; exit 1; fi'],
        },
      },
      mutants: [{
        id: 'C1',
        file: 'src.txt',
        find: 'alpha',
        replace: 'beta',
        nth: 1,
        suite: 'anchor',
        note: 'compile',
      }],
    }));
    writeFileSync(join(dir, 'killed.json'), JSON.stringify({
      suites: {
        anchor: {
          cwd: '.',
          argv: ['sh', '-c', 'if grep -q beta src.txt; then echo "[FAIL: revert] test_sample() (gas: 1)"; exit 1; fi'],
        },
      },
      mutants: [{
        id: 'K1',
        file: 'src.txt',
        find: 'alpha',
        replace: 'beta',
        nth: 1,
        suite: 'anchor',
        note: 'killed',
      }],
    }));
    const compiled = runListed(dir, 'compile.json');
    const compiledOut = `${compiled.stdout || ''}${compiled.stderr || ''}`;
    assert.equal(compiled.status, 0, compiledOut);
    assert.match(compiledOut, /^MUT\tC1\tCOMPILE_FAIL\t/m);
    assert.equal(/^MUT\tC1\tKILLED\t/m.test(compiledOut), false);
    assert.equal(readFileSync(join(dir, 'src.txt'), 'utf8'), 'alpha\n');

    const killed = runListed(dir, 'killed.json');
    const killedOut = `${killed.stdout || ''}${killed.stderr || ''}`;
    assert.equal(killed.status, 0, killedOut);
    assert.match(killedOut, /^KILLED_BY\tK1\ttest_sample/m);
    assert.match(killedOut, /^MUT\tK1\tKILLED\t/m);
    assert.equal(readFileSync(join(dir, 'src.txt'), 'utf8'), 'alpha\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tapRepo(dir) {
  const init = spawnSync('git', ['init'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  writeFileSync(join(dir, 'src.txt'), 'alpha\n');
}

const TAP_FAIL = [
  "const fs=require('fs');",
  "if(!fs.readFileSync('src.txt','utf8').includes('beta')) process.exit(0);",
  "console.log('TAP version 13');",
  "console.log('not ok 1 - sample assertion');",
  "console.log('  ---');",
  "console.log(\"  code: 'ERR_ASSERTION'\");",
  "console.log('  ...');",
  "console.log('not ok 2 - thrown failure');",
  "console.log('  ---');",
  "console.log('  code: ERR_TEST_FAILURE');",
  "console.log('  ...');",
  'process.exit(1);',
].join('');

test('killOn ERR_ASSERTION names the assertion and ignores other failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mut-kill-'));
  try {
    tapRepo(dir);
    writeFileSync(join(dir, 'assert.json'), JSON.stringify({
      killOn: 'ERR_ASSERTION',
      suites: { anchor: { cwd: '.', argv: ['node', '-e', TAP_FAIL] } },
      mutants: [{
        id: 'A1', file: 'src.txt', find: 'alpha', replace: 'beta', nth: 1, suite: 'anchor', note: 'assertion',
      }],
    }));
    writeFileSync(join(dir, 'throw.json'), JSON.stringify({
      killOn: 'ERR_ASSERTION',
      suites: {
        anchor: {
          cwd: '.',
          argv: ['node', '-e', "const fs=require('fs'); if(!fs.readFileSync('src.txt','utf8').includes('beta')) process.exit(0); console.log('not ok 1 - load failed'); console.log('  ---'); console.log(\"  code: 'ERR_TEST_FAILURE'\"); console.log('  ...'); process.exit(1);"],
        },
      },
      mutants: [{
        id: 'E1', file: 'src.txt', find: 'alpha', replace: 'beta', nth: 1, suite: 'anchor', note: 'throw',
      }],
    }));
    writeFileSync(join(dir, 'equiv.json'), JSON.stringify({
      killOn: 'ERR_ASSERTION',
      suites: {},
      mutants: [{
        id: 'Q1',
        equivalent: true,
        reason: 'both branches append the same bytes',
        file: 'src.txt',
        find: 'alpha',
        replace: 'beta',
        nth: 1,
        suite: 'anchor',
      }],
    }));
    const asserted = runListed(dir, 'assert.json');
    const assertedOut = `${asserted.stdout || ''}${asserted.stderr || ''}`;
    assert.equal(asserted.status, 0, assertedOut);
    assert.match(assertedOut, /^KILLED_BY\tA1\tsample assertion/m);
    assert.match(assertedOut, /^MUT\tA1\tKILLED\t/m);
    assert.equal(/thrown failure/.test(assertedOut.split('KILLED_BY')[1] || ''), false);
    assert.equal(readFileSync(join(dir, 'src.txt'), 'utf8'), 'alpha\n');

    const thrown = runListed(dir, 'throw.json');
    const thrownOut = `${thrown.stdout || ''}${thrown.stderr || ''}`;
    assert.match(thrownOut, /^MUT\tE1\tERROR\t/m);
    assert.equal(/^MUT\tE1\tKILLED\t/m.test(thrownOut), false);
    assert.equal(readFileSync(join(dir, 'src.txt'), 'utf8'), 'alpha\n');

    const equiv = runListed(dir, 'equiv.json');
    const equivOut = `${equiv.stdout || ''}${equiv.stderr || ''}`;
    assert.equal(equiv.status, 0, equivOut);
    assert.match(equivOut, /^MUT\tQ1\tEQUIVALENT\tboth branches append the same bytes/m);
    assert.equal(readFileSync(join(dir, 'src.txt'), 'utf8'), 'alpha\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the runner waits on MUTANT_LOCK and releases it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mut-lock-'));
  const lock = join(dir, 'mutant.lock');
  let holder = null;
  try {
    tapRepo(dir);
    writeFileSync(join(dir, 'pass.json'), JSON.stringify({
      suites: { anchor: { cwd: '.', argv: ['node', '-e', 'process.exit(0)'] } },
      mutants: [{
        id: 'P1', file: 'src.txt', find: 'nope', replace: 'beta', nth: 1, suite: 'anchor', note: 'missing',
      }],
    }));
    holder = spawn('flock', ['-x', lock, 'sh', '-c', 'echo HELD; cat'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      let buf = '';
      holder.stdout.on('data', (chunk) => {
        buf += chunk;
        if (buf.includes('HELD')) resolve();
      });
      holder.on('error', reject);
    });
    const child = spawn(process.execPath, [
      runner, dir, '--list', join(dir, 'pass.json'), '--no-unshare', '--timeout-sec', '20',
    ], { env: { ...process.env, MUTANT_LOCK: lock } });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(out.includes('BASELINE'), false, out);
    holder.stdin.end();
    const status = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(status, 0, out);
    assert.match(out, /^LOCK\theld/m);
    assert.match(out, /^BASELINE\tanchor\tPASS/m);
    assert.match(out, /^MUT\tP1\tNOT_APPLIED\t/m);
  } finally {
    if (holder) {
      try { holder.stdin.end(); } catch { /* closed */ }
      try { holder.kill('SIGKILL'); } catch { /* gone */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
