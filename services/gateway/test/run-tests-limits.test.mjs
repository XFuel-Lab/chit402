import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  countMismatches,
  fileProblems,
  fileTestCounts,
  filesWithoutCompletion,
  problemMessages,
  fileDurations,
  fileSkipCounts,
  readCountManifest,
  readManifest,
  runTestFiles,
  skipCapLines,
  staleManifestEntries,
  nodeOptionsTokens,
  normaliseOption,
  resolveSkipCap,
  stripTestFilters,
  testFilterArgs,
  writeCounts,
} from '../scripts/run-tests.mjs';
import { checkShardCoverage, parseFileShard, partitionFiles } from '../scripts/gateway-shards.mjs';
import { pinnedSchedulerTimeout, timerIsReferenced, tracksGatewayCaller } from '../scripts/leak-guard.mjs';
import fileDoneReporter from '../scripts/file-done-reporter.mjs';

const gatewayDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const SLOW = 'test/fixtures/run-tests/slow.fixture.mjs';
const QUICK = 'test/fixtures/run-tests/quick.fixture.mjs';
const EARLY = 'test/fixtures/run-tests/exits-early.fixture.mjs';
const LEAK = 'test/fixtures/run-tests/leaks-handle.fixture.mjs';
const LEAK_INTERVAL = 'test/fixtures/run-tests/leaks-interval.fixture.mjs';
const LEAK_STORE = 'test/fixtures/run-tests/leaks-store.fixture.mjs';
const STORE_QUIET = 'test/fixtures/run-tests/store-no-flush.fixture.mjs';
const CLOSES = 'test/fixtures/run-tests/closes-handles.fixture.mjs';
const LEAK_HANDLER = 'test/fixtures/run-tests/leaks-from-handler.fixture.mjs';
const FAILS = 'test/fixtures/run-tests/fails.fixture.mjs';
const SKIPS = 'test/fixtures/run-tests/skips.fixture.mjs';
const CANCELLED = 'test/fixtures/run-tests/cancelled.fixture.mjs';
const NESTED_TIMEOUT = 'test/fixtures/run-tests/nested-timeout.fixture.mjs';

function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('run-tests: a file past the per-file limit fails the run and is named', { timeout: 60_000 }, () => {
  const errors = [];
  const code = runTestFiles([QUICK, SLOW], {
    cwd: gatewayDir,
    timeoutMs: 1500,
    stdio: 'pipe',
    env: childEnv(),
    error: (line) => errors.push(line),
  });
  const out = errors.join('\n');
  assert.equal(code, 1, out);
  const slowAbs = resolve(gatewayDir, SLOW);
  assert.ok(errors.some((line) => line.includes(slowAbs) && /testTimeoutFailure/.test(line)), out);
  assert.equal(errors.some((line) => line.includes(resolve(gatewayDir, QUICK))), false, out);
});

test('run-tests: files inside the limit pass with no problem lines', { timeout: 60_000 }, () => {
  const errors = [];
  const code = runTestFiles([QUICK], {
    cwd: gatewayDir,
    timeoutMs: 30_000,
    stdio: 'pipe',
    env: childEnv(),
    error: (line) => errors.push(line),
  });
  assert.equal(code, 0, errors.join('\n'));
  assert.deepEqual(errors, []);
});

test('fileProblems reads timeout and cancelled rows, dedupes, and problem rows are not completions', () => {
  const a = '/tmp/a.test.mjs';
  const b = '/tmp/b.test.mjs';
  const records = [
    { file: a, passed: true },
    { file: b, passed: false, problem: 'testTimeoutFailure', test: b },
    { file: b, passed: false, problem: 'testTimeoutFailure', test: b },
    { file: a, problem: 'cancelledByParent', test: 'inner' },
    { file: '/tmp/c.test.mjs', problem: 'cancelledByParent', test: 'orphan' },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n{"fi';
  const problems = fileProblems(records);
  assert.deepEqual(problems, [
    { file: b, problem: 'testTimeoutFailure', test: b },
    { file: a, problem: 'cancelledByParent', test: 'inner' },
    { file: '/tmp/c.test.mjs', problem: 'cancelledByParent', test: 'orphan' },
  ]);
  assert.deepEqual(filesWithoutCompletion(records, [a, b, '/tmp/c.test.mjs']), ['/tmp/c.test.mjs'], 'a problem row alone is not a completion');
  const lines = problemMessages(problems);
  assert.ok(/FAIL \/tmp\/b\.test\.mjs hit the per-file time limit \(testTimeoutFailure\)\./.test(lines[0]), lines[0]);
  assert.ok(/FAIL \/tmp\/a\.test\.mjs had a cancelled test \(cancelledByParent\), test: inner\./.test(lines[1]), lines[1]);
  assert.deepEqual(fileProblems(''), []);
});

test('run-tests main passes its own argv through and the reporter records problems', () => {
  const runner = readFileSync(join(gatewayDir, 'scripts/run-tests.mjs'), 'utf8');
  assert.ok(/nodeArgs,\s*\n\s*expected,\s*\n\s*maxSkipped: skipCap\.cap,\s*\n\s*skipCapSource: skipCap\.source,/.test(runner), 'main forwards node args and checks the manifest and the skip cap');
  assert.ok(/parseFileShard\(args\)/.test(runner), 'main strips --file-shard before node sees argv');
  assert.ok(/const args = process\.argv\.slice\(2\);/.test(runner), 'args are the runner argv');
  const reporter = readFileSync(join(gatewayDir, 'scripts/file-done-reporter.mjs'), 'utf8');
  assert.ok(/'testTimeoutFailure', 'cancelledByParent'/.test(reporter), 'reporter records timeouts and cancellations');
  assert.ok(/event\.type !== 'test:complete' && event\.type !== 'test:fail'/.test(reporter), 'reporter reads test:complete, which arrives before test:fail');
});

function run(files, extra = {}) {
  const errors = [];
  const code = runTestFiles(files, {
    cwd: gatewayDir,
    timeoutMs: 30_000,
    stdio: 'pipe',
    env: childEnv(),
    error: (line) => errors.push(line),
    ...extra,
  });
  return { code, errors, out: errors.join('\n') };
}

test('run-tests: a file that exits 0 partway fails against its manifest count', { timeout: 60_000 }, () => {
  // Without the count check this run is green: the file exits 0 and writes its
  // completion row. This is the shape of a cut-short file.
  const bare = run([EARLY]);
  assert.equal(bare.code, 0, `the early exit alone looks green: ${bare.out}`);
  const { code, errors, out } = run([QUICK, EARLY], { expected: { [QUICK]: 2, [EARLY]: 3 } });
  assert.equal(code, 1, out);
  assert.ok(errors.some((line) => /FAIL test\/fixtures\/run-tests\/exits-early\.fixture\.mjs reported ([0-2] of 3 expected tests|no test count, so 0 of 3 expected tests are confirmed)/.test(line)), out);
  assert.equal(errors.some((line) => line.includes(QUICK)), false, out);
});

test('run-tests: a count above the manifest, or a file missing from it, fails and says how to regenerate', { timeout: 60_000 }, () => {
  const lowered = run([QUICK], { expected: { [QUICK]: 1 } });
  assert.equal(lowered.code, 1, lowered.out);
  assert.ok(/FAIL test\/fixtures\/run-tests\/quick\.fixture\.mjs reported 2 tests but test\/test-counts\.json expects 1\./.test(lowered.out), lowered.out);
  assert.ok(/npm run test:counts/.test(lowered.out), lowered.out);
  const absent = run([QUICK], { expected: {} });
  assert.equal(absent.code, 1, absent.out);
  assert.ok(/FAIL test\/fixtures\/run-tests\/quick\.fixture\.mjs is not in test\/test-counts\.json \(it reported 2 tests\)/.test(absent.out), absent.out);
});

test('run-tests: a matching manifest passes and reports per-file counts', { timeout: 60_000 }, () => {
  let counts;
  const { code, errors } = run([QUICK], { expected: { [QUICK]: 2 }, onCounts: (c) => { counts = c; } });
  assert.equal(code, 0, errors.join('\n'));
  assert.deepEqual(errors, []);
  assert.deepEqual(counts, { [QUICK]: 2 });
});

test('run-tests: a server, interval, or task store left open fails immediately by name', { timeout: 60_000 }, () => {
  const started = Date.now();
  const { code, errors, out } = run([QUICK, LEAK], { timeoutMs: 30_000, expected: { [QUICK]: 2, [LEAK]: 1 } });
  assert.equal(code, 1, out);
  assert.ok(Date.now() - started < 15_000, `leak failure took ${Date.now() - started}ms`);
  assert.equal(errors.some((line) => /testTimeoutFailure/.test(line)), false, out);
  const guard = join(gatewayDir, 'scripts/leak-guard.mjs');
  const env = childEnv();
  const direct = (file) => spawnSync(process.execPath, ['--import', guard, '--test', '--test-concurrency=1', file], {
    cwd: gatewayDir, encoding: 'utf8', timeout: 30_000, env,
  });
  const server = direct(LEAK);
  assert.equal(server.status, 1, server.stdout + server.stderr);
  assert.match(server.stdout + server.stderr, /leak-guard: "opens a server and leaves it open" left \d+ resource/);
  assert.match(server.stdout + server.stderr, /open server/);
  const interval = direct(LEAK_INTERVAL);
  assert.equal(interval.status, 1, interval.stdout + interval.stderr);
  assert.match(interval.stdout + interval.stderr, /leak-guard: "leaves an interval" left \d+ resource/);
  assert.match(interval.stdout + interval.stderr, /interval every 60000ms/);
  const store = direct(LEAK_STORE);
  assert.equal(store.status, 1, store.stdout + store.stderr);
  assert.match(store.stdout + store.stderr, /leak-guard: "leaves a task store" left 1 resource\b/);
  assert.match(store.stdout + store.stderr, /PersistentTaskStore interval every 10000ms/);
  assert.doesNotMatch(store.stdout + store.stderr, /3600000ms/);
  // Node 20 TAP is `ok 2 - …`. Node 24's spec reporter is `✔ …`.
  assert.match(store.stdout + store.stderr, /(?:^|\n)\s*(?:ok \d+ - |✔ )destroy stops the store/m);
  const quiet = direct(STORE_QUIET);
  assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
  const closed = direct(CLOSES);
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const handler = direct(LEAK_HANDLER);
  assert.equal(handler.status, 1, handler.stdout + handler.stderr);
  assert.match(handler.stdout + handler.stderr, /leak-guard: "a gateway timer armed inside an express handler is a leak" left \d+ resource/);
  assert.match(handler.stdout + handler.stderr, /timeout in 60000ms/);
  const gatewayFrame = '    at armGatewayTimer (file:///agent/repos/chit402/services/gateway/test/fixtures/run-tests/leaks-from-handler.fixture.mjs:8:18)';
  const expressFrame = '    at Layer.handle (file:///agent/repos/chit402/services/gateway/node_modules/express/lib/router/layer.js:95:5)';
  const wsFrame = '    at WebSocketServer.emit (file:///agent/repos/chit402/services/gateway/node_modules/ws/lib/websocket-server.js:10:5)';
  assert.equal(tracksGatewayCaller(`${gatewayFrame}\n${expressFrame}\n${wsFrame}`), true);
  assert.equal(tracksGatewayCaller(`${expressFrame}\n${gatewayFrame}`), false);
  assert.equal(tracksGatewayCaller(`${wsFrame}\n${gatewayFrame}`), false);
  const schedulerJs = '    at stop (file:///agent/repos/chit402/services/gateway/src/v13-anchor-scheduler.js:1712:32)';
  const schedulerTest = '    at TestContext.<anonymous> (file:///agent/repos/chit402/services/gateway/test/v13-anchor-scheduler.test.mjs:1791:31)';
  const otherTest = '    at TestContext.<anonymous> (file:///agent/repos/chit402/services/gateway/test/close-path-sealer.test.mjs:10:1)';
  const helper = '    at hang (file:///agent/repos/chit402/services/gateway/src/other-helper.js:10:1)';
  const inSchedulerTest = `${schedulerJs}\n${schedulerTest}`;
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 5_000, stack: inSchedulerTest }), true);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 4_000, stack: schedulerTest }), true);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 400, stack: schedulerTest }), true);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 3_600_000, stack: inSchedulerTest }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 3_600_000, stack: schedulerTest }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 4_000, stack: otherTest }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 5_000, stack: `${schedulerJs}\n${otherTest}` }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 5_001, stack: inSchedulerTest }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: 400, stack: `${helper}\n${schedulerTest}` }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'interval', delay: 5_000, stack: inSchedulerTest }), false);
  assert.equal(pinnedSchedulerTimeout({ kind: 'timeout', delay: null, stack: inSchedulerTest }), false);
  assert.equal(timerIsReferenced({ hasRef() { return true; } }), true);
  assert.equal(timerIsReferenced({ hasRef() { return false; } }), false);
  assert.equal(timerIsReferenced({ hasRef() { throw new Error('unreadable'); } }), true);
  assert.equal(timerIsReferenced({}), false);
});

test('fileTestCounts reads count rows only, and a file with no count row is zero', () => {
  const a = resolve(gatewayDir, 'test/a.test.mjs');
  const b = resolve(gatewayDir, 'test/b.test.mjs');
  const records = [
    { file: a, passed: true },
    { file: b, passed: true },
    { file: a, tests: 5 },
    { file: b, problem: 'cancelledByParent', test: 'x' },
  ].map((row) => JSON.stringify(row)).join('\n') + '\n{"file":"' + b + '","tes';
  const counts = fileTestCounts(records);
  assert.deepEqual([...counts], [[a, 5]]);
  const withDuration = `${records}\n${JSON.stringify({ file: a, passed: true, ms: 12.5 })}\n`;
  assert.equal(fileDurations(withDuration).get(a), 12.5);
  assert.equal(fileDurations(records).has(a), false);
  const lines = countMismatches(counts, ['test/a.test.mjs', 'test/b.test.mjs'], { 'test/a.test.mjs': 5, 'test/b.test.mjs': 3 }, gatewayDir);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(/FAIL test\/b\.test\.mjs reported no test count, so 0 of 3 expected tests are confirmed\. The file exited before any test finished, or the reporter's stream was cut/.test(lines[0]), lines[0]);
  assert.deepEqual(staleManifestEntries({ 'test/a.test.mjs': 5, 'test/gone.test.mjs': 1 }, ['test/a.test.mjs']).length, 1);
  assert.ok(/lists test\/gone\.test\.mjs, which does not exist/.test(staleManifestEntries({ 'test/gone.test.mjs': 1 }, [])[0]));
});

test('readCountManifest rejects a malformed manifest and a total that does not add up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'counts-'));
  try {
    const path = join(dir, 'c.json');
    const bad = [
      {},
      { total: 1, files: [] },
      { total: 0, files: { 'test/a.test.mjs': 0 } },
      { total: 2, files: { 'test/a.test.mjs': 1.5 } },
      { total: 9, files: { 'test/a.test.mjs': 3 } },
    ];
    for (const body of bad) {
      writeFileSync(path, JSON.stringify(body));
      assert.throws(() => readCountManifest(path), undefined, JSON.stringify(body));
    }
    writeFileSync(path, JSON.stringify({ total: 3, skipped: 0, files: { 'test/a.test.mjs': 3 } }));
    assert.deepEqual(readCountManifest(path), { 'test/a.test.mjs': 3 });
    assert.deepEqual(readManifest(path), { files: { 'test/a.test.mjs': 3 }, skipped: 0 });
    for (const skipped of [undefined, -1, 1.5, '3', null]) {
      writeFileSync(path, JSON.stringify({ total: 3, skipped, files: { 'test/a.test.mjs': 3 } }));
      assert.throws(() => readManifest(path), /skipped/, `skipped ${JSON.stringify(skipped)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the runner spawns node without --test-force-exit and --write-counts refuses extra arguments', () => {
  const runner = readFileSync(join(gatewayDir, 'scripts/run-tests.mjs'), 'utf8');
  const spawnArgs = runner.slice(runner.indexOf('spawnSync(\n    process.execPath,'), runner.indexOf('      ...files,\n'));
  assert.ok(/'--test-concurrency=1',/.test(spawnArgs), 'found the spawn arguments');
  assert.ok(!/--test-force-exit/.test(spawnArgs), 'no force-exit in the spawn arguments');
  assert.ok(/'--import', leakGuard/.test(spawnArgs), 'the leak guard is preloaded');
  assert.ok(/if \(args\.length !== 1\)/.test(runner), '--write-counts takes no other arguments');
  assert.ok(/--write-counts cannot be combined with --file-shard/.test(runner), '--write-counts refuses a shard');
  const manifestFiles = Object.keys(readManifest(join(gatewayDir, 'test/test-counts.json')).files).sort();
  const parts = [1, 2, 3, 4].map((index) => partitionFiles(manifestFiles, index, 4));
  assert.deepEqual(parts.flat().sort(), manifestFiles, 'four shards cover every manifest file once');
  assert.equal(new Set(parts.flat()).size, manifestFiles.length);
  const recorded = JSON.parse(readFileSync(join(gatewayDir, 'scripts/shard-weights.json'), 'utf8'));
  const byDuration = [1, 2, 3, 4].map((index) => partitionFiles(manifestFiles, index, 4, recorded));
  assert.deepEqual(byDuration.flat().sort(), manifestFiles, 'the duration map still assigns every manifest file once');
  assert.equal(new Set(byDuration.flat()).size, manifestFiles.length);
  const weighted = [1, 2, 3, 4].map((index) => partitionFiles(['a', 'b', 'c', 'd'], index, 4, { a: 10, b: 1, c: 1, d: 1 }));
  assert.deepEqual(weighted.map((bin) => bin.slice().sort()), [['a'], ['b'], ['c'], ['d']]);
  assert.deepEqual(partitionFiles(['a', 'b', 'c', 'd', 'e'], 1, 4), ['a', 'e']);
  assert.throws(() => parseFileShard(['--file-shard=0/4']), /out of range/);
  assert.throws(() => parseFileShard(['--file-shard=5/4']), /out of range/);
  assert.deepEqual(parseFileShard(['--file-shard=2/4', '--trace-warnings']), { shard: { index: 2, count: 4 }, args: ['--trace-warnings'] });
  assert.deepEqual(parseFileShard(['--file_shard', '1/4']), { shard: { index: 1, count: 4 }, args: [] });
  const badShard = spawnSync(process.execPath, ['scripts/run-tests.mjs', '--file-shard=9/4'], { cwd: gatewayDir, encoding: 'utf8', timeout: 30_000, env: childEnv() });
  assert.equal(badShard.status, 1, badShard.stderr);
  assert.match(badShard.stderr, /--file-shard=9\/4 is out of range/);
  assert.doesNotMatch(badShard.stdout, /^TAP version/m);
  const manifest = { total: 3, skipped: 0, files: { 'test/a.test.mjs': 2, 'test/b.test.mjs': 1 } };
  const okRecords = [
    { shard: '1/2', files: ['test/a.test.mjs'], counts: { 'test/a.test.mjs': 2 }, skipped: { 'test/a.test.mjs': 0 }, exitCode: 0 },
    { shard: '2/2', files: ['test/b.test.mjs'], counts: { 'test/b.test.mjs': 1 }, skipped: { 'test/b.test.mjs': 0 }, exitCode: 0 },
  ];
  assert.deepEqual(checkShardCoverage(manifest, ['test/a.test.mjs', 'test/b.test.mjs'], okRecords, { maxSkipped: 0, shardResult: 'success' }), []);
  const doubled = checkShardCoverage(manifest, ['test/a.test.mjs', 'test/b.test.mjs'], [
    okRecords[0],
    { shard: '2/2', files: ['test/a.test.mjs', 'test/b.test.mjs'], counts: { 'test/a.test.mjs': 2, 'test/b.test.mjs': 1 }, skipped: {}, exitCode: 0 },
  ], { maxSkipped: 0, shardResult: 'success' });
  assert.ok(doubled.some((line) => /test\/a\.test\.mjs ran in shard 1\/2 and again in shard 2\/2/.test(line)), doubled.join('\n'));
  const missing = checkShardCoverage(manifest, ['test/a.test.mjs', 'test/b.test.mjs'], [okRecords[0]], { maxSkipped: 0, shardResult: 'success' });
  assert.ok(missing.some((line) => /shard 2\/2 did not upload a record/.test(line)), missing.join('\n'));
  assert.ok(missing.some((line) => /test\/b\.test\.mjs did not run in any shard/.test(line)), missing.join('\n'));
  const short = checkShardCoverage(manifest, ['test/a.test.mjs', 'test/b.test.mjs'], [
    { shard: '1/2', files: ['test/a.test.mjs'], counts: { 'test/a.test.mjs': 1 }, skipped: {}, exitCode: 0 },
    okRecords[1],
  ], { maxSkipped: 0, shardResult: 'failure' });
  assert.ok(short.some((line) => /result "failure"/.test(line)), short.join('\n'));
  assert.ok(short.some((line) => /test\/a\.test\.mjs reported 1 tests/.test(line)), short.join('\n'));
  const cancelled = checkShardCoverage(manifest, ['test/a.test.mjs', 'test/b.test.mjs'], okRecords, { maxSkipped: 0, shardResult: 'cancelled' });
  assert.ok(cancelled.some((line) => /result "cancelled"/.test(line)), cancelled.join('\n'));
  assert.ok(/if \(code !== 0 \|\| !counts\)/.test(runner), '--write-counts writes only after a clean run');
  const pkg = JSON.parse(readFileSync(join(gatewayDir, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
  assert.equal(pkg.scripts['test:counts'], 'node scripts/run-tests.mjs --write-counts');
});

// S-1: test filters. A skipped test emits test:pass, so a filtered run keeps the
// manifest counts and used to exit 0 with nothing executed.

test('S-1: the runner refuses test filters in its arguments and spawns nothing', { timeout: 60_000 }, () => {
  for (const nodeArgs of [
    ['--test-name-pattern=^zzNOMATCH$'],
    ['--test-name-pattern', '^zzNOMATCH$'],
    ['--test-skip-pattern=quick'],
    ['--test-only'],
    ['--test-shard=1/2'],
  ]) {
    const { code, errors, out } = run([QUICK], { nodeArgs, expected: { [QUICK]: 2 }, maxSkipped: 0 });
    assert.equal(code, 1, `${nodeArgs.join(' ')}: ${out}`);
    assert.equal(errors.length, 1, out);
    assert.ok(/^run-tests: refusing test option --test-/.test(errors[0]), errors[0]);
  }
  assert.deepEqual(testFilterArgs(['--test-name-pattern', 'x', '--test-only', '--trace-warnings', '--test-shard=1/3']), ['--test-name-pattern', '--test-only', '--test-shard=1/3']);
  assert.deepEqual(testFilterArgs(['--trace-warnings', '--test-timeout=5']), []);
  assert.deepEqual(testFilterArgs(undefined), []);
});

test('S-1: ordinary node arguments still pass through', { timeout: 60_000 }, () => {
  const { code, errors } = run([QUICK], { nodeArgs: ['--trace-warnings'], expected: { [QUICK]: 2 }, maxSkipped: 0 });
  assert.equal(code, 0, errors.join('\n'));
  assert.deepEqual(errors, []);
});

test('S-1: test filters are stripped from NODE_OPTIONS before node runs', { timeout: 60_000 }, () => {
  // --test-only in NODE_OPTIONS skips every test not marked only. With the strip,
  // both quick tests run and none is skipped, so a zero skip cap holds.
  const env = { ...childEnv(), NODE_OPTIONS: '--test-only --max-old-space-size=4096' };
  let skipped;
  const { code, errors, out } = run([QUICK], { env, expected: { [QUICK]: 2 }, maxSkipped: 0, onCounts: (_c, s) => { skipped = s; } });
  assert.equal(code, 0, out);
  assert.equal(skipped, 0, out);
  assert.equal(errors.length, 1, out);
  assert.ok(/^run-tests: removed --test-only from NODE_OPTIONS/.test(errors[0]), errors[0]);
  assert.deepEqual(stripTestFilters('--test-only --max-old-space-size=4096'), { value: '--max-old-space-size=4096', removed: ['--test-only'] });
  assert.deepEqual(stripTestFilters('--test-name-pattern x --inspect=0 --test-skip-pattern=y --test-shard 1/2'), { value: '--inspect=0', removed: ['--test-name-pattern', 'x', '--test-skip-pattern=y', '--test-shard', '1/2'] });
  assert.deepEqual(stripTestFilters(undefined), { value: '', removed: [] });
});

test('S-1: a run that skips more tests than the manifest allows fails and names the file', { timeout: 60_000 }, () => {
  const over = run([QUICK, SKIPS], { expected: { [QUICK]: 2, [SKIPS]: 3 }, maxSkipped: 1 });
  assert.equal(over.code, 1, over.out);
  assert.ok(over.errors.some((line) => /FAIL 2 tests were skipped, more than the 1 test\/test-counts\.json allows/.test(line) && line.includes(`${SKIPS} (2)`)), over.out);
  let skipped;
  const at = run([QUICK, SKIPS], { expected: { [QUICK]: 2, [SKIPS]: 3 }, maxSkipped: 2, onCounts: (_c, s) => { skipped = s; } });
  assert.equal(at.code, 0, at.out);
  assert.equal(skipped, 2, 'skip and todo both count');
});

test('S-1: the skip cap alone catches the review repro shape (72 tests, 72 skipped)', () => {
  // Defence in depth for a filter that gets past both guards, for example a
  // new node flag: the count rows match the manifest, but the skips do not.
  const a = resolve(gatewayDir, 'test/a.test.mjs');
  const records = `${JSON.stringify({ file: a, tests: 72, skipped: 72 })}\n${JSON.stringify({ file: resolve(gatewayDir, 'test/b.test.mjs'), tests: 2 })}\n`;
  const skips = fileSkipCounts(records);
  assert.deepEqual([...skips.values()], [72, 0]);
  const lines = skipCapLines(skips, 3, gatewayDir);
  assert.equal(lines.length, 1);
  assert.ok(/FAIL 72 tests were skipped, more than the 3/.test(lines[0]), lines[0]);
  assert.deepEqual(skipCapLines(fileSkipCounts(`${JSON.stringify({ file: a, tests: 5, skipped: 3 })}\n`), 3, gatewayDir), []);
});

test('S-1: main reads the skip cap from the manifest, and the manifest records one', () => {
  const runner = readFileSync(join(gatewayDir, 'scripts/run-tests.mjs'), 'utf8');
  assert.ok(/\(\{ files: expected, skipped: maxSkipped \} = readManifest\(\)\);/.test(runner), 'main takes maxSkipped from test-counts.json');
  const manifest = readManifest(join(gatewayDir, 'test/test-counts.json'));
  assert.ok(Number.isInteger(manifest.skipped) && manifest.skipped <= 10, `skipped cap ${manifest.skipped}`);
});

// M-1: gaps in the runner tests from the #653 review.

test('M-1 R16: an ordinary failing assertion fails the run', { timeout: 60_000 }, () => {
  const { code, out } = run([QUICK, FAILS], { expected: { [QUICK]: 2, [FAILS]: 2 }, maxSkipped: 0 });
  assert.equal(code, 1, out);
});

test('M-1 R2: a file exactly one test short fails', () => {
  const a = resolve(gatewayDir, 'test/a.test.mjs');
  const lines = countMismatches(new Map([[a, 2]]), ['test/a.test.mjs'], { 'test/a.test.mjs': 3 }, gatewayDir);
  assert.equal(lines.length, 1, 'one short is a mismatch');
  assert.ok(/FAIL test\/a\.test\.mjs reported 2 of 3 expected tests\. It stopped early or tests were removed\./.test(lines[0]), lines[0]);
  assert.deepEqual(countMismatches(new Map([[a, 3]]), ['test/a.test.mjs'], { 'test/a.test.mjs': 3 }, gatewayDir), []);
});

async function reporterRows(events) {
  async function* source() { for (const e of events) yield e; }
  const rows = [];
  for await (const chunk of fileDoneReporter(source())) rows.push(JSON.parse(chunk));
  return rows;
}

test('M-1 R10/R11: the reporter counts tests, not suites or the file-level event', async () => {
  const file = resolve(gatewayDir, 'test/x.test.mjs');
  const rows = await reporterRows([
    { type: 'test:pass', data: { name: 'leaf one', nesting: 1, file, details: { type: 'test' } } },
    { type: 'test:fail', data: { name: 'leaf two', nesting: 1, file, details: { type: 'test' } } },
    { type: 'test:pass', data: { name: 'skipped leaf', nesting: 1, file, skip: true, details: { type: 'test' } } },
    { type: 'test:pass', data: { name: 'todo leaf', nesting: 0, file, todo: true, details: { type: 'test' } } },
    { type: 'test:pass', data: { name: 'a suite', nesting: 0, file, details: { type: 'suite' } } },
    { type: 'test:complete', data: { name: file, nesting: 0, file, details: { passed: true } } },
    { type: 'test:pass', data: { name: file, nesting: 0, file, details: {} } },
  ]);
  assert.deepEqual(rows, [{ file, passed: true }, { file, tests: 4, skipped: 2 }]);
});

test('M-1 R23: --write-counts refuses a file that reported no tests and writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'counts-'));
  try {
    const countsPath = join(dir, 'c.json');
    const errors = [];
    const files = ['test/a.test.mjs', 'test/b.test.mjs'];
    const empty = writeCounts(files, ['--write-counts'], {
      countsPath,
      error: (line) => errors.push(line),
      log: () => {},
      run: (_f, o) => { o.onCounts({ 'test/a.test.mjs': 2, 'test/b.test.mjs': 0 }, 0); return 0; },
    });
    assert.equal(empty, 1, errors.join('\n'));
    assert.ok(/no tests reported for test\/b\.test\.mjs/.test(errors.join('\n')), errors.join('\n'));
    assert.throws(() => readFileSync(countsPath), /ENOENT/);
    const ok = writeCounts(files, ['--write-counts'], {
      countsPath,
      error: (line) => errors.push(line),
      log: () => {},
      run: (_f, o) => { o.onCounts({ 'test/a.test.mjs': 2, 'test/b.test.mjs': 1 }, 1); return 0; },
    });
    assert.equal(ok, 0);
    assert.deepEqual(readManifest(countsPath), { files: { 'test/a.test.mjs': 2, 'test/b.test.mjs': 1 }, skipped: 1 });
    // A second write keeps the recorded cap (1) and hands it to the run, even
    // when this machine skipped none.
    let capSeen;
    const again = writeCounts(files, ['--write-counts'], {
      countsPath,
      error: (line) => errors.push(line),
      log: () => {},
      run: (_f, o) => { capSeen = o.maxSkipped; o.onCounts({ 'test/a.test.mjs': 2, 'test/b.test.mjs': 1 }, 0); return 0; },
    });
    assert.equal(again, 0);
    assert.equal(capSeen, 1, 'the recorded cap is applied to the run');
    assert.equal(readManifest(countsPath).skipped, 1, 'the recorded cap is kept');
    const filtered = writeCounts(files, ['--write-counts', '--test-only'], { countsPath: join(dir, 'd.json'), error: (line) => errors.push(line), log: () => {}, run: () => 0 });
    assert.equal(filtered, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// M-2: the whole-suite cap names the file that was running.

test('M-2: the whole-suite cap fails the run and names the file still running', { timeout: 60_000 }, () => {
  const { code, errors, out } = run([QUICK, SLOW], { timeoutMs: 60_000, suiteTimeoutMs: 4000, expected: { [QUICK]: 2, [SLOW]: 2 }, maxSkipped: 0 });
  assert.equal(code, 1, out);
  assert.ok(errors.some((line) => /test process killed \(SIGKILL\)/.test(line)), out);
  assert.ok(errors.some((line) => /FAIL the whole-suite cap of 4 s hit with 1 file unfinished: test\/fixtures\/run-tests\/slow\.fixture\.mjs\. Look at those first/.test(line)), out);
  assert.equal(errors.some((line) => /unfinished.*quick\.fixture/.test(line)), false, out);
});

test('M-2: the suite cap is 900 s and the gateway shard step and job timeouts sit above it, in order', () => {
  const runner = readFileSync(join(gatewayDir, 'scripts/run-tests.mjs'), 'utf8');
  const capMatch = /export const SUITE_TIMEOUT_MS = (\d+) \* 60 \* 1000;/.exec(runner);
  assert.ok(capMatch, 'SUITE_TIMEOUT_MS is parsed');
  const cap = Number(capMatch[1]);
  assert.ok(/timeout: suiteTimeoutMs,/.test(runner), 'spawnSync uses the suite cap');
  const yml = readFileSync(join(gatewayDir, '../../.github/workflows/test.yml'), 'utf8');
  const shard = yml.slice(yml.indexOf('\n  gateway-shard:'), yml.indexOf('\n  gateway:'));
  const jobMatch = /\n    timeout-minutes: (\d+)\n/.exec(shard);
  assert.ok(jobMatch, 'gateway shard job sets timeout-minutes');
  const jobMinutes = Number(jobMatch[1]);
  const step = /- name: Gateway tests[^\n]*\n(?:        [^\n]*\n)*?        timeout-minutes: (\d+)\n/.exec(shard);
  assert.ok(step, 'gateway shard step sets timeout-minutes');
  const stepMinutes = Number(step[1]);
  assert.ok(cap < stepMinutes && stepMinutes < jobMinutes, `cap ${cap} step ${stepMinutes} job ${jobMinutes}`);
  const aggregate = yml.slice(yml.indexOf('\n  gateway:'), yml.indexOf('\n  cdp-spend-store:'));
  assert.ok(/\n    name: Gateway Tests\n/.test(aggregate), 'the required check name stays Gateway Tests');
  assert.ok(/\n    needs: gateway-shard\n/.test(aggregate), 'Gateway Tests waits for every shard');
  assert.ok(/check-gateway-shards\.mjs/.test(aggregate), 'the aggregate checks the shard records');
  assert.match(aggregate, /\n    if: always\(\)\n/);
  assert.doesNotMatch(aggregate, /!cancelled\(\)/);
});

// #652 survivors: behaviour, not source text.

test('#652 M13b: a cancelled subtest fails the run and names the file and the test', { timeout: 60_000 }, () => {
  const { code, errors, out } = run([QUICK, CANCELLED], { expected: { [QUICK]: 2, [CANCELLED]: 2 }, maxSkipped: 0 });
  const abs = resolve(gatewayDir, CANCELLED);
  const major = Number(process.versions.node.split('.')[0]);
  // Node 20 cancels the un-awaited subtest. Node 24 waits and reports it passed.
  if (major >= 24) {
    assert.equal(code, 0, out);
    assert.equal(errors.some((line) => line.includes(abs)), false, out);
    return;
  }
  assert.equal(code, 1, out);
  assert.ok(errors.some((line) => line.includes(abs) && /had a cancelled test \(cancelledByParent\), test: cancelled orphan subtest\./.test(line)), out);
  assert.equal(errors.some((line) => line.includes(resolve(gatewayDir, QUICK))), false, out);
});

test('#652 M16: a timeout on a nested test only is reported from its nested row, by name', { timeout: 60_000 }, () => {
  const { code, errors, out } = run([QUICK, NESTED_TIMEOUT], { expected: { [QUICK]: 2, [NESTED_TIMEOUT]: 2 }, maxSkipped: 0 });
  assert.equal(code, 1, out);
  const abs = resolve(gatewayDir, NESTED_TIMEOUT);
  assert.ok(errors.some((line) => line.includes(abs) && /hit the per-file time limit \(testTimeoutFailure\), test: nested timeout inner\./.test(line)), out);
});

// S-B (pr654 review): the guard reads options the way node does.

test('S-B: argv spellings node accepts are refused: _ for -, quotes, =value, force-exit, isolation none', { timeout: 60_000 }, () => {
  for (const nodeArgs of [
    ['--test_only'],
    ['--test_name_pattern=x'],
    ['"--test-only"'],
    ["'--test-name-pattern=x'"],
    ['--test-name-pattern="x"'],
    ['--test-force-exit'],
    ['--test_force_exit'],
    ['--test-isolation=none'],
    ['--test-isolation', 'none'],
    ['--test_isolation="none"'],
    ['--experimental-test-isolation=none'],
  ]) {
    const { code, errors, out } = run([QUICK], { nodeArgs, expected: { [QUICK]: 2 }, maxSkipped: 0 });
    assert.equal(code, 1, `${nodeArgs.join(' ')}: ${out}`);
    assert.equal(errors.length, 1, out);
    assert.ok(/^run-tests: refusing test option /.test(errors[0]), errors[0]);
  }
  // Isolation `process` is the default and stays allowed, in both forms.
  for (const nodeArgs of [['--test-isolation=process'], ['--test-isolation', 'process']]) {
    assert.deepEqual(testFilterArgs(nodeArgs), [], nodeArgs.join(' '));
  }
  assert.deepEqual(normaliseOption('"--test_name_pattern=\'x\'"'), { name: '--test-name-pattern', value: 'x' });
  assert.deepEqual(normaliseOption('--test_only'), { name: '--test-only', value: null });
});

test('S-B: NODE_OPTIONS spellings are stripped: --test_only, "--test-only", quoted values, force-exit, isolation none', { timeout: 60_000 }, () => {
  for (const nodeOptions of ['--test_only', '"--test-only"', '--test_only --max-old-space-size=4096']) {
    const env = { ...childEnv(), NODE_OPTIONS: nodeOptions };
    let skipped;
    const { code, errors, out } = run([QUICK], { env, expected: { [QUICK]: 2 }, maxSkipped: 0, onCounts: (_c, n) => { skipped = n; } });
    assert.equal(code, 0, `${nodeOptions}: ${out}`);
    assert.equal(skipped, 0, `${nodeOptions}: nothing skipped`);
    assert.equal(errors.length, 1, out);
    assert.ok(/^run-tests: removed --test[-_]only from NODE_OPTIONS/.test(errors[0]), errors[0]);
  }
  assert.deepEqual(stripTestFilters('--test_only --max-old-space-size=4096'), { value: '--max-old-space-size=4096', removed: ['--test_only'] });
  assert.deepEqual(stripTestFilters('"--test-name-pattern=a b" --inspect=0'), { value: '--inspect=0', removed: ['--test-name-pattern=a b'] });
  assert.deepEqual(stripTestFilters('--test-force-exit --test-isolation=none --experimental-test-isolation none'), { value: '', removed: ['--test-force-exit', '--test-isolation=none', '--experimental-test-isolation', 'none'] });
  assert.deepEqual(stripTestFilters('--test-isolation=process "--title=a b"'), { value: '--test-isolation=process "--title=a b"', removed: [] });
  assert.deepEqual(nodeOptionsTokens('"a\\"b" c'), [{ raw: '"a\\"b"', text: 'a"b' }, { raw: 'c', text: 'c' }]);
});

test('N-a: a value-less filter followed by an option strips only the filter', () => {
  assert.deepEqual(stripTestFilters('--test-name-pattern --inspect=0'), { value: '--inspect=0', removed: ['--test-name-pattern'] });
  assert.deepEqual(stripTestFilters('--test-shard --max-old-space-size=64'), { value: '--max-old-space-size=64', removed: ['--test-shard'] });
  assert.deepEqual(testFilterArgs(['--test-isolation', '--trace-warnings']), ['--test-isolation'], 'isolation with no value is refused, and the next option is not taken as its value');
});

// S-A (pr654 review): CI runs with a skip cap of 0.

test('S-A: RUN_TESTS_MAX_SKIPPED may lower the skip cap, never raise it', () => {
  assert.deepEqual(resolveSkipCap(3, {}), { cap: 3, source: 'test/test-counts.json' });
  assert.deepEqual(resolveSkipCap(3, { RUN_TESTS_MAX_SKIPPED: '0' }), { cap: 0, source: 'RUN_TESTS_MAX_SKIPPED' });
  assert.deepEqual(resolveSkipCap(3, { RUN_TESTS_MAX_SKIPPED: '3' }), { cap: 3, source: 'RUN_TESTS_MAX_SKIPPED' });
  for (const raw of ['4', '99', '', ' 0', '-1', '0.5', 'zero', '1e1']) {
    const got = resolveSkipCap(3, { RUN_TESTS_MAX_SKIPPED: raw });
    assert.ok('error' in got && /Refusing to run/.test(got.error), `${JSON.stringify(raw)}: ${JSON.stringify(got)}`);
  }
  assert.ok(/may only lower the cap/.test(resolveSkipCap(3, { RUN_TESTS_MAX_SKIPPED: '4' }).error));
});

test('S-A: a skip in a run capped at 0 fails and names RUN_TESTS_MAX_SKIPPED', { timeout: 60_000 }, () => {
  const { code, errors, out } = run([QUICK, SKIPS], { expected: { [QUICK]: 2, [SKIPS]: 3 }, maxSkipped: 0, skipCapSource: 'RUN_TESTS_MAX_SKIPPED' });
  assert.equal(code, 1, out);
  assert.ok(errors.some((line) => /FAIL 2 tests were skipped, more than the 0 RUN_TESTS_MAX_SKIPPED allows/.test(line)), out);
});

test('S-A: the runner refuses an override above the manifest before running anything', { timeout: 60_000 }, () => {
  const env = { ...childEnv(), RUN_TESTS_MAX_SKIPPED: '9' };
  // --test-only is refused later, in runTestFiles, so even if the cap check
  // were missing this child would stop before running the suite.
  const r = spawnSync(process.execPath, ['scripts/run-tests.mjs', '--test-only'], { cwd: gatewayDir, env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(/RUN_TESTS_MAX_SKIPPED=9 is above the \d+ skipped tests test\/test-counts\.json allows/.test(r.stderr), r.stderr);
  assert.ok(!/^TAP version/m.test(r.stdout), 'no test ran');
});

test('S-A: main applies the resolved cap, and the gateway CI step sets it to 0', () => {
  const runner = readFileSync(join(gatewayDir, 'scripts/run-tests.mjs'), 'utf8');
  assert.ok(/const skipCap = resolveSkipCap\(maxSkipped\);/.test(runner), 'main resolves the cap');
  assert.ok(/maxSkipped: skipCap\.cap,\n\s*skipCapSource: skipCap\.source/.test(runner), 'main runs with the resolved cap');
  const yml = readFileSync(join(gatewayDir, '../../.github/workflows/test.yml'), 'utf8');
  const shard = yml.slice(yml.indexOf('\n  gateway-shard:'), yml.indexOf('\n  gateway:'));
  const step = shard.slice(shard.indexOf('- name: Gateway tests'));
  const stepBody = step.slice(0, step.indexOf('\n        run:'));
  assert.ok(/\n        env:\n          RUN_TESTS_MAX_SKIPPED: '0'\n/.test(stepBody), 'the shard step sets RUN_TESTS_MAX_SKIPPED to 0');
  assert.ok(/run: node scripts\/run-tests\.mjs --file-shard=\$\{\{ matrix\.shard \}\}\/4\n/.test(step), 'the shard step passes --file-shard and not a node test filter');
  const aggregate = yml.slice(yml.indexOf('\n  gateway:'), yml.indexOf('\n  cdp-spend-store:'));
  assert.ok(/SHARD_RESULT: \$\{\{ needs\.gateway-shard\.result \}\}/.test(aggregate), 'the aggregate sees the shard result');
  assert.ok(/RUN_TESTS_MAX_SKIPPED: '0'/.test(aggregate), 'the aggregate also caps skips at 0');
});
