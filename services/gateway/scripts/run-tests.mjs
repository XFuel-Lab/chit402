/**
 * Runs every `test/*.test.mjs`.
 *
 * The list used to be spelled out by hand in `npm test`, and a file that was
 * never added to it simply never ran: `provider-health` and `edgecloud-extract`
 * both sat green and unexecuted, the latter for long enough that nobody
 * remembered writing it. Discovery removes the failure mode rather than
 * documenting it.
 *
 * `node --test "test/*.test.mjs"` does the same in one line, but glob patterns
 * need Node 21+ and `engines` allows 20 (CI pins 20), where the pattern is
 * treated as a literal filename. Reading the directory works on every version
 * and in every shell.
 *
 * Expected test counts. test/test-counts.json holds the number of tests each
 * file reports. A run fails when a file reports a different number, when a
 * file is not in the manifest, or when the manifest names a file that is gone.
 * Fewer tests than expected is how a cut-short file shows up: it can exit 0 and
 * still have skipped the rest of its tests, which the pass/fail totals cannot
 * show. After adding or removing tests, regenerate and commit the manifest:
 *
 *   npm run test:counts        (node scripts/run-tests.mjs --write-counts)
 *
 * --write-counts runs the full suite and writes the file only when every file
 * finished, nothing timed out or was cancelled, and nothing failed. It takes no
 * other arguments, so a filtered run cannot write a lowered count.
 *
 * Test filters. A skipped test still emits test:pass, so a filtered run keeps
 * every count row equal to the manifest and exits 0 with nothing executed
 * (`--test-name-pattern='^none$'` gave "pass 0, skipped 72"). Two guards:
 *   - The runner refuses --test-name-pattern, --test-skip-pattern, --test-only
 *     and --test-shard in its arguments, and strips them from NODE_OPTIONS
 *     before spawning node. It reads them the way node does (quotes removed,
 *     `_` as `-`, `--flag=value`), and treats --test-force-exit and test
 *     isolation `none` the same way.
 *   - test-counts.json records `skipped`, the most skipped and todo tests a
 *     run may have. A run that skips more fails. Some skips depend on the
 *     machine (a root user can read a mode-000 file, anvil may be missing), so
 *     the number is the worst legitimate case, not one run's count:
 *     --write-counts keeps the recorded number and fails a run over it.
 *     Raising it is a hand edit, visible in the diff. CI has none of those
 *     skips and sets RUN_TESTS_MAX_SKIPPED=0, which may only lower the cap.
 *
 * Shards. `--file-shard=1/4` runs one slice of the sorted file list. It is
 * the runner's own flag and is not forwarded to node. `--test-shard` stays
 * refused. A slice still checks each of its files against test-counts.json.
 * It does not, by itself, prove the other slices ran. CI writes one record
 * per slice (RUN_TESTS_SHARD_RECORD) and check-gateway-shards.mjs fails
 * unless those records cover every file once and the counts still add up.
 * scripts/shard-weights.json is a recorded per-file duration map. Shards use
 * it to pack the long files apart. A file with no weight still runs, on the
 * default weight. Without the map, slices are round-robin by sorted name.
 *
 * Leak guard. The spawned node --test process preloads scripts/leak-guard.mjs.
 * A test that still has a gateway timer, interval, or listening server after
 * its own after() hooks fails immediately, by name, instead of throwing later
 * from a timer that outlived the test.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';
import { parseFileShard, partitionFiles } from './gateway-shards.mjs';

const SHARD_WEIGHTS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'shard-weights.json');

/** Recorded per-file durations. No map means round-robin. A file missing from the map uses the default weight. */
export function loadShardWeights(path = SHARD_WEIGHTS_PATH) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('run-tests: scripts/shard-weights.json must be an object of file to milliseconds.');
  }
  return parsed;
}

/**
 * Hard cap on the whole node --test process. The loaded full suite has grown
 * past 600 s on CI, so this is 900 s. The gateway job's timeout-minutes in
 * .github/workflows/test.yml sits above it, so this cap fires first and names
 * the file that was running.
 */
export const SUITE_TIMEOUT_MS = 15 * 60 * 1000;

const gatewayDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const COUNTS_PATH = join(gatewayDir, 'test', 'test-counts.json');
/** node --test options that run fewer tests than the full suite. */
export const TEST_FILTER_FLAGS = ['--test-name-pattern', '--test-skip-pattern', '--test-only', '--test-shard'];

/**
 * Other node --test options the runner refuses. --test-force-exit was removed
 * in #653 on purpose: under load it cut a file's event stream. Test isolation
 * `none` runs every file in one process, so the per-file completion and count
 * records no longer describe files. Isolation `process` is the default and is
 * allowed.
 */
export const REFUSED_TEST_FLAGS = ['--test-force-exit'];
export const ISOLATION_FLAGS = ['--test-isolation', '--experimental-test-isolation'];

/** Options that never take a value. */
const NO_VALUE_FLAGS = new Set(['--test-only', '--test-force-exit']);

/** The environment variable CI sets to lower the skip cap (see resolveSkipCap). */
export const SKIP_CAP_ENV = 'RUN_TESTS_MAX_SKIPPED';

/**
 * An option token as node reads it: surrounding quotes (single or double,
 * balanced or not) removed, and `_` read as `-` in the name, since node
 * accepts --test_only for --test-only. `value` is the part after `=`, or null.
 * @param {string} token
 * @returns {{ name: string, value: string | null }}
 */
export function normaliseOption(token) {
  const unquote = (text) => text.replace(/^['"]+/, '').replace(/['"]+$/, '');
  const bare = unquote(String(token ?? '').trim());
  const eq = bare.indexOf('=');
  const name = (eq < 0 ? bare : bare.slice(0, eq)).replace(/_/g, '-');
  return { name, value: eq < 0 ? null : unquote(bare.slice(eq + 1)) };
}

/**
 * Refused options in a token list: test filters, --test-force-exit and test
 * isolation other than `process`, in every spelling normaliseOption reads.
 * Each hit is the token's index and how many tokens it uses (2 when a value
 * follows as its own token, as in `--test-name-pattern x`).
 * @param {string[]} tokens
 * @returns {{ index: number, take: number }[]}
 */
function refusedOptions(tokens) {
  const hits = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const { name, value } = normaliseOption(tokens[i]);
    const next = i + 1 < tokens.length ? normaliseOption(tokens[i + 1]) : null;
    // A following token that is not itself an option is this option's value.
    const valueToken = value === null && !NO_VALUE_FLAGS.has(name) && next !== null && !next.name.startsWith('-');
    if (TEST_FILTER_FLAGS.includes(name) || REFUSED_TEST_FLAGS.includes(name)) {
      hits.push({ index: i, take: valueToken ? 2 : 1 });
    } else if (ISOLATION_FLAGS.includes(name)) {
      const mode = value !== null ? value : (valueToken ? next.name : null);
      if (mode !== 'process') hits.push({ index: i, take: valueToken ? 2 : 1 });
    } else {
      continue;
    }
    if (valueToken) i += 1;
  }
  return hits;
}

/**
 * Refused option tokens in an argument list, as given (`--test-only`,
 * `--test_name_pattern=x`, `--test-isolation=none`, or the flag token of
 * `--test-name-pattern x`).
 * @param {string[]} args
 * @returns {string[]}
 */
export function testFilterArgs(args) {
  const list = (args || []).map(String);
  return refusedOptions(list).map(({ index }) => list[index]);
}

/**
 * NODE_OPTIONS split the way node splits it: on whitespace, with a
 * double-quoted section (backslash escapes inside) kept in one token and its
 * quotes removed. `raw` is the token as written, `text` as node reads it.
 * @param {string} value
 * @returns {{ raw: string, text: string }[]}
 */
export function nodeOptionsTokens(value) {
  const tokens = [];
  const src = String(value || '');
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (i >= src.length) break;
    const begin = i;
    let text = '';
    let quoted = false;
    while (i < src.length && (quoted || !/\s/.test(src[i]))) {
      const ch = src[i];
      if (ch === '"') {
        quoted = !quoted;
      } else if (quoted && ch === '\\' && i + 1 < src.length) {
        i += 1;
        text += src[i];
      } else {
        text += ch;
      }
      i += 1;
    }
    tokens.push({ raw: src.slice(begin, i), text });
  }
  return tokens;
}

/**
 * NODE_OPTIONS with every refused option removed (see refusedOptions),
 * including the value of a space-separated `--test-name-pattern x`. Returns
 * the cleaned string (kept tokens as written) and what was removed (as node
 * reads it).
 * @param {string | undefined} value
 * @returns {{ value: string, removed: string[] }}
 */
export function stripTestFilters(value) {
  const tokens = nodeOptionsTokens(value);
  const drop = new Set();
  for (const { index, take } of refusedOptions(tokens.map((t) => t.text))) {
    for (let k = 0; k < take; k += 1) drop.add(index + k);
  }
  return {
    value: tokens.filter((_, i) => !drop.has(i)).map((t) => t.raw).join(' '),
    removed: tokens.filter((_, i) => drop.has(i)).map((t) => t.text),
  };
}

/**
 * The skip cap for this run. The manifest's `skipped` is the worst legitimate
 * machine (root, no anvil). CI has none of those skips, so the gateway step
 * sets RUN_TESTS_MAX_SKIPPED=0 and any skip there fails. The variable may only
 * lower the cap: a value above the manifest, or one that is not a whole number
 * (an empty string included), is an error and the run does not start.
 * @param {number} manifestSkipped
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ cap: number, source: string } | { error: string }}
 */
export function resolveSkipCap(manifestSkipped, env = process.env) {
  if (!Object.prototype.hasOwnProperty.call(env, SKIP_CAP_ENV) || env[SKIP_CAP_ENV] === undefined) {
    return { cap: manifestSkipped, source: 'test/test-counts.json' };
  }
  const raw = String(env[SKIP_CAP_ENV]);
  if (!/^\d+$/.test(raw)) return { error: `run-tests: ${SKIP_CAP_ENV}=${JSON.stringify(raw)} is not a whole number. Refusing to run.` };
  const cap = Number(raw);
  if (cap > manifestSkipped) {
    return { error: `run-tests: ${SKIP_CAP_ENV}=${cap} is above the ${manifestSkipped} skipped tests test/test-counts.json allows. It may only lower the cap. Refusing to run.` };
  }
  return { cap, source: SKIP_CAP_ENV };
}

const REGENERATE = 'If the change is intended, run `npm run test:counts` in services/gateway and commit test/test-counts.json.';

/**
 * Files that never produced a completion record. `records` is JSON lines from
 * file-done-reporter. A blank line is skipped. A partial last line does not
 * throw. TAP text is not consulted: a passing file has no `ok N - <file>` line.
 * @param {string} records
 * @param {string[]} files absolute paths, the same paths the reporter writes
 * @returns {string[]}
 */
export function filesWithoutCompletion(records, files) {
  const done = new Set();
  const lines = String(records || '').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      // A completion row has `passed`. A row with only a problem is not one.
      if (row && row.file && 'passed' in row) done.add(row.file);
    } catch {
      // A partial last line, or any line that is not JSON, is not a completion.
    }
  }
  return files.filter((file) => !done.has(file));
}

/**
 * Files whose output had a testTimeoutFailure or a cancelled test, from the
 * problem rows file-done-reporter writes. One entry per file, problem and test.
 * @param {string} records
 * @returns {{ file: string, problem: string, test: string }[]}
 */
export function fileProblems(records) {
  const seen = new Map();
  for (const line of String(records || '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || !row.file || !row.problem) continue;
    const key = `${row.file}\u0000${row.problem}\u0000${row.test || ''}`;
    if (!seen.has(key)) seen.set(key, { file: row.file, problem: row.problem, test: String(row.test || '') });
  }
  return [...seen.values()];
}

/**
 * The lines run-tests prints for problem rows. Exported for the runner test.
 * @param {{ file: string, problem: string, test: string }[]} problems
 */
export function problemMessages(problems) {
  return problems.map(({ file, problem, test }) => {
    const what = problem === 'testTimeoutFailure' ? 'hit the per-file time limit (testTimeoutFailure)' : 'had a cancelled test (cancelledByParent)';
    const which = test && test !== file ? `, test: ${test}` : '';
    return `run-tests: FAIL ${file} ${what}${which}. Its tests are missing from the totals.`;
  });
}

/**
 * Tests reported per file, from the count rows file-done-reporter writes when
 * its stream ends. Keys are the absolute paths the reporter writes.
 * @param {string} records
 * @returns {Map<string, number>}
 */
export function fileTestCounts(records) {
  const counts = new Map();
  for (const line of String(records || '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row && row.file && Number.isInteger(row.tests) && !('passed' in row)) counts.set(row.file, row.tests);
  }
  return counts;
}

/**
 * Skipped and todo tests per file, from the same count rows. A count row with
 * no `skipped` field counts as zero skipped.
 * @param {string} records
 * @returns {Map<string, number>}
 */
export function fileSkipCounts(records) {
  const skips = new Map();
  for (const line of String(records || '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row && row.file && Number.isInteger(row.tests) && !('passed' in row)) skips.set(row.file, Number.isInteger(row.skipped) ? row.skipped : 0);
  }
  return skips;
}

/**
 * Per-file duration in milliseconds, from the completion row's `ms` field
 * (the file-level event's duration_ms). Files with no duration are absent.
 * @param {string} records
 * @returns {Map<string, number>}
 */
export function fileDurations(records) {
  const durations = new Map();
  for (const line of String(records || '').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row && row.file && 'passed' in row && Number.isFinite(row.ms)) durations.set(row.file, row.ms);
  }
  return durations;
}

/**
 * Lines for a run that skipped more tests than the manifest allows.
 * @param {Map<string, number>} skips from fileSkipCounts
 * @param {number} maxSkipped the cap (manifest `skipped`, or RUN_TESTS_MAX_SKIPPED)
 * @param {string} cwd
 * @param {string} [source] where the cap came from, for the message
 * @param {string} cwd
 * @returns {string[]}
 */
export function skipCapLines(skips, maxSkipped, cwd, source = 'test/test-counts.json') {
  const total = [...skips.values()].reduce((a, b) => a + b, 0);
  if (total <= maxSkipped) return [];
  const worst = [...skips].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([file, n]) => `${relative(cwd, file)} (${n})`).join(', ');
  return [`run-tests: FAIL ${total} tests were skipped, more than the ${maxSkipped} ${source} allows. A test filter (--test-name-pattern, --test-only) or a new skip can make a run green with tests not executed. Most skipped: ${worst}. If a new skip is intended, raise \`skipped\` in test/test-counts.json by hand and say why in the PR; npm run test:counts keeps the recorded number.`];
}

/**
 * Lines for every file whose reported count differs from the manifest. A file
 * with no count row counts as zero. Files are paths relative to cwd, which are
 * also the manifest keys (test/<name>.test.mjs).
 * @param {Map<string, number>} counts from fileTestCounts
 * @param {string[]} files paths relative to cwd
 * @param {Record<string, number>} expected manifest `files` object
 * @param {string} cwd
 * @returns {string[]}
 */
export function countMismatches(counts, files, expected, cwd) {
  const lines = [];
  for (const file of files) {
    const got = counts.get(resolve(cwd, file)) || 0;
    if (!Object.prototype.hasOwnProperty.call(expected, file)) {
      lines.push(`run-tests: FAIL ${file} is not in test/test-counts.json (it reported ${got} tests). ${REGENERATE}`);
      continue;
    }
    const want = expected[file];
    if (!counts.has(resolve(cwd, file))) {
      lines.push(`run-tests: FAIL ${file} reported no test count, so 0 of ${want} expected tests are confirmed. The file exited before any test finished, or the reporter's stream was cut before it wrote its count rows (for example under --test-force-exit). ${REGENERATE}`);
    } else if (got < want) {
      lines.push(`run-tests: FAIL ${file} reported ${got} of ${want} expected tests. It stopped early or tests were removed. ${REGENERATE}`);
    } else if (got > want) {
      lines.push(`run-tests: FAIL ${file} reported ${got} tests but test/test-counts.json expects ${want}. ${REGENERATE}`);
    }
  }
  return lines;
}

/**
 * Manifest entries with no file on disk.
 * @param {Record<string, number>} expected
 * @param {string[]} files
 */
export function staleManifestEntries(expected, files) {
  const present = new Set(files);
  return Object.keys(expected).filter((file) => !present.has(file))
    .map((file) => `run-tests: FAIL test/test-counts.json lists ${file}, which does not exist. ${REGENERATE}`);
}

/**
 * Reads and checks test/test-counts.json. Throws on a malformed file.
 * @param {string} [path]
 * @returns {Record<string, number>}
 */
export function readCountManifest(path = COUNTS_PATH) {
  return readManifest(path).files;
}

/**
 * Reads and checks test/test-counts.json, including `skipped`, the most
 * skipped and todo tests a run may have. Throws on a malformed file.
 * @param {string} [path]
 * @returns {{ files: Record<string, number>, skipped: number }}
 */
export function readManifest(path = COUNTS_PATH) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const files = parsed && parsed.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('test-counts.json has no files object');
  for (const [file, n] of Object.entries(files)) {
    if (!Number.isInteger(n) || n < 1) throw new Error(`test-counts.json: ${file} has count ${JSON.stringify(n)}`);
  }
  const sum = Object.values(files).reduce((a, b) => a + b, 0);
  if (parsed.total !== sum) throw new Error(`test-counts.json: total ${JSON.stringify(parsed.total)} is not the sum of its files (${sum})`);
  if (!Number.isInteger(parsed.skipped) || parsed.skipped < 0) throw new Error(`test-counts.json: skipped ${JSON.stringify(parsed.skipped)} is not a whole number`);
  return { files, skipped: parsed.skipped };
}

/**
 * Run the given files the way CI does and return the exit code. Errors are
 * written with `error`. Options exist for the runner test.
 * @param {string[]} files paths relative to cwd
 * When `expected` is given, every file's reported count must equal it. When
 * `onCounts` is given, it receives the per-file counts (relative paths) and
 * the total skipped. When `maxSkipped` is given, a run that skips more fails.
 * `suiteTimeoutMs` is the hard cap on the whole node --test process.
 * `onResult` is called once, including when the run fails, with the per-file
 * counts, skips, and durations that were actually recorded.
 * @param {{ cwd?: string, timeoutMs?: number, suiteTimeoutMs?: number, stdio?: any, env?: NodeJS.ProcessEnv, nodeArgs?: string[], error?: (line: string) => void, expected?: Record<string, number>, maxSkipped?: number, skipCapSource?: string, onCounts?: (counts: Record<string, number>, skipped: number) => void, onResult?: (result: { files: string[], counts: Record<string, number>, skipped: Record<string, number>, durationsMs: Record<string, number>, exitCode: number, elapsedMs: number }) => void }} [opts]
 */
export function runTestFiles(files, opts = {}) {
  const cwd = opts.cwd || gatewayDir;
  // 180s. The anchor scheduler file pads a 1024-leaf tree on every
  // broadcast, so a slow runner crosses 120s without a hung test.
  const timeoutMs = opts.timeoutMs || 180000;
  const error = opts.error || ((line) => console.error(line));
  const baseEnv = opts.env || process.env;
  const suiteTimeoutMs = opts.suiteTimeoutMs || SUITE_TIMEOUT_MS;
  const started = Date.now();
  const emit = (code, maps = {}) => {
    if (opts.onResult) {
      opts.onResult({
        files,
        counts: maps.counts || {},
        skipped: maps.skipped || {},
        durationsMs: maps.durations || {},
        exitCode: code,
        elapsedMs: Date.now() - started,
      });
    }
    return code;
  };

  const filters = testFilterArgs(opts.nodeArgs);
  if (filters.length > 0) {
    error(`run-tests: refusing test option ${filters.join(' ')}. A test filter reports skipped tests as passing and can exit 0 with nothing executed; --test-force-exit and test isolation none break the per-file records. Run node --test on the file directly to debug.`);
    return emit(1);
  }
  const nodeOptions = stripTestFilters(baseEnv.NODE_OPTIONS);
  if (nodeOptions.removed.length > 0) {
    error(`run-tests: removed ${nodeOptions.removed.join(' ')} from NODE_OPTIONS for the test run. Test filters, --test-force-exit and test isolation none are not allowed.`);
  }

  // Node options have to precede the file list. A per-test timeout so one hung
  // file cannot pin CI the way a missing filename used to skip it; spawnSync
  // also gets a hard cap so a stuck worker is killed rather than left running.
  //
  // Files run one at a time. The parallel scheduler under-counted
  // receipt.test.mjs by a different amount on each run.
  //
  // No `--test-force-exit`. It was added because some files left the event
  // loop busy, but under load it also cut the tail of a file's event stream:
  // the file still wrote its completion row and the run exited 0 with tests
  // missing (3 of 15 loaded runs in an A/B, 0 of 15 without it). Every file
  // now exits on its own. scripts/leak-guard.mjs fails a test that still has
  // a gateway timer, interval, or listening server after its own after()
  // hooks, then clears that handle so the file can continue. A handle the
  // guard does not see (a child process or a socket) still holds the file
  // open, hits the per-file limit, and fails as a testTimeoutFailure.
  //
  // Completion is a second reporter, not a TAP line. Node 20 and 22 do not
  // print `ok N - test/<file>` for a passing file. TAP streams to stdout.
  // An unset NODE_ENV means 'development', which starts pino-pretty in a
  // worker thread whose MessagePort can keep a finished file alive.
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  const recordFile = join(dir, 'files.jsonl');
  const reporter = join(gatewayDir, 'scripts', 'file-done-reporter.mjs');
  const leakGuard = join(gatewayDir, 'scripts', 'leak-guard.mjs');
  const { status, error: spawnError, signal } = spawnSync(
    process.execPath,
    [
      '--import', leakGuard,
      '--test',
      '--test-concurrency=1',
      `--test-timeout=${timeoutMs}`,
      '--test-reporter=tap',
      '--test-reporter-destination=stdout',
      `--test-reporter=${reporter}`,
      `--test-reporter-destination=${recordFile}`,
      ...(opts.nodeArgs || []),
      ...files,
    ],
    {
      stdio: opts.stdio || 'inherit',
      cwd,
      timeout: suiteTimeoutMs,
      killSignal: 'SIGKILL',
      env: {
        ...baseEnv,
        NODE_OPTIONS: nodeOptions.value,
        NODE_ENV: baseEnv.NODE_ENV || 'test',
        // Ephemeral key resets in this process may drop an in-memory history
        // chain. Production never reads this flag.
        ISSUER_HISTORY_TEST_ROTATION: baseEnv.ISSUER_HISTORY_TEST_ROTATION || 'true',
        // Test files load throwaway issuer keys. A set ISSUER_PRIVATE_KEY counts
        // as production unless this opt-out is set, and the opt-out never
        // covers the production kid (src/production-process.js).
        ISSUER_TEST_KEY: baseEnv.ISSUER_TEST_KEY || '1',
      },
    },
  );

  let records = '';
  try {
    records = readFileSync(recordFile, 'utf8');
  } catch {
    records = '';
  }
  rmSync(dir, { recursive: true, force: true });

  const counts = fileTestCounts(records);
  const skips = fileSkipCounts(records);
  const durations = fileDurations(records);
  const byFile = {};
  const skippedByFile = {};
  const durationByFile = {};
  for (const file of files) {
    const abs = resolve(cwd, file);
    if (counts.has(abs)) byFile[file] = counts.get(abs);
    skippedByFile[file] = skips.get(abs) || 0;
    if (durations.has(abs)) durationByFile[file] = durations.get(abs);
  }
  const maps = { counts: byFile, skipped: skippedByFile, durations: durationByFile };

  // spawnSync reports the suite cap as an ETIMEDOUT error with signal SIGKILL.
  const capHit = (spawnError && spawnError.code === 'ETIMEDOUT') || signal === 'SIGKILL';
  if (spawnError && !capHit) {
    error(`run-tests: ${spawnError.message}`);
    return emit(1, maps);
  }
  if (signal || capHit) {
    error(`run-tests: test process killed (${signal || 'SIGKILL'})`);
    const unfinished = filesWithoutCompletion(records, files.map((file) => resolve(cwd, file)));
    if (capHit && unfinished.length > 0) {
      // The files without a completion row were running or had not started
      // when the cap hit. Name them, so the red run points somewhere.
      const shown = unfinished.slice(0, 5).map((file) => relative(cwd, file)).join(', ');
      const more = unfinished.length > 5 ? ` and ${unfinished.length - 5} more` : '';
      error(`run-tests: FAIL the whole-suite cap of ${Math.round(suiteTimeoutMs / 1000)} s hit with ${unfinished.length} file${unfinished.length === 1 ? '' : 's'} unfinished: ${shown}${more}. Look at those first; if the suite has simply grown, raise SUITE_TIMEOUT_MS in scripts/run-tests.mjs and timeout-minutes in .github/workflows/test.yml together.`);
    }
    return emit(1, maps);
  }
  const missing = filesWithoutCompletion(records, files.map((file) => resolve(cwd, file)));
  if (missing.length > 0) {
    error(`run-tests: these files did not finish: ${missing.join(', ')}`);
    return emit(1, maps);
  }
  const problems = fileProblems(records);
  if (problems.length > 0) {
    for (const line of problemMessages(problems)) error(line);
    return emit(1, maps);
  }
  if (opts.expected) {
    const mismatches = countMismatches(counts, files, opts.expected, cwd);
    if (mismatches.length > 0) {
      for (const line of mismatches) error(line);
      return emit(1, maps);
    }
  }
  if (opts.maxSkipped !== undefined) {
    const over = skipCapLines(skips, opts.maxSkipped, cwd, opts.skipCapSource);
    if (over.length > 0) {
      for (const line of over) error(line);
      return emit(1, maps);
    }
  }
  if (opts.onCounts) {
    opts.onCounts(Object.fromEntries(files.map((file) => [file, counts.get(resolve(cwd, file)) || 0])), [...skips.values()].reduce((a, b) => a + b, 0));
  }
  return emit(status ?? 1, maps);
}

function main() {
  const files = readdirSync(join(gatewayDir, 'test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `test/${name}`);

  // A green run over zero files is the one outcome worse than a red one.
  if (files.length === 0) {
    console.error('run-tests: no test/*.test.mjs files found. Refusing to report success.');
    process.exitCode = 1;
    return;
  }
  const args = process.argv.slice(2);
  let shard = null;
  let nodeArgs = args;
  try {
    ({ shard, args: nodeArgs } = parseFileShard(args));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }
  if (args.includes('--write-counts')) {
    if (shard) {
      console.error('run-tests: --write-counts cannot be combined with --file-shard, so a slice cannot write lower counts.');
      process.exitCode = 1;
      return;
    }
    process.exitCode = writeCounts(files, args);
    return;
  }

  let expected;
  let maxSkipped;
  try {
    ({ files: expected, skipped: maxSkipped } = readManifest());
  } catch (err) {
    console.error(`run-tests: cannot read test/test-counts.json (${err.message}). ${REGENERATE}`);
    process.exitCode = 1;
    return;
  }
  const stale = staleManifestEntries(expected, files);
  if (stale.length > 0) {
    for (const line of stale) console.error(line);
    process.exitCode = 1;
    return;
  }
  const skipCap = resolveSkipCap(maxSkipped);
  if ('error' in skipCap) {
    console.error(skipCap.error);
    process.exitCode = 1;
    return;
  }
  const selected = shard ? partitionFiles(files, shard.index, shard.count, loadShardWeights()) : files;
  if (selected.length === 0) {
    console.error(`run-tests: shard ${shard.index}/${shard.count} has no files. Refusing to report success.`);
    process.exitCode = 1;
    return;
  }
  let recorded = null;
  const code = runTestFiles(selected, {
    nodeArgs,
    expected,
    maxSkipped: skipCap.cap,
    skipCapSource: skipCap.source,
    onResult: (result) => { recorded = result; },
  });
  const recordPath = process.env.RUN_TESTS_SHARD_RECORD;
  if (recordPath) {
    const body = {
      shard: shard ? `${shard.index}/${shard.count}` : `1/1`,
      files: selected,
      counts: recorded?.counts || {},
      skipped: recorded?.skipped || {},
      durationsMs: recorded?.durationsMs || {},
      exitCode: code,
    };
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, `${JSON.stringify(body, null, 2)}\n`);
  }
  const total = Object.values(recorded?.counts || {}).reduce((sum, n) => sum + n, 0);
  const skipped = Object.values(recorded?.skipped || {}).reduce((sum, n) => sum + n, 0);
  const elapsed = ((recorded?.elapsedMs || 0) / 1000).toFixed(1);
  const which = shard ? `shard ${shard.index}/${shard.count}` : 'full suite';
  console.log(`run-tests: ${which} ran ${selected.length} files, ${total} tests, ${skipped} skipped, ${elapsed}s, exit ${code}.`);
  const slow = Object.entries(recorded?.durationsMs || {}).sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([file, ms]) => `${file} ${(ms / 1000).toFixed(1)}s`).join(', ');
  if (slow) console.log(`run-tests: slowest: ${slow}`);
  process.exitCode = code;
}

/**
 * --write-counts. Exported for the runner test, which passes `run` and
 * `countsPath` so it never runs the suite or writes the real manifest.
 * @param {string[]} files
 * @param {string[]} args
 * @param {{ run?: typeof runTestFiles, countsPath?: string, error?: (line: string) => void, log?: (line: string) => void }} [opts]
 */
export function writeCounts(files, args, opts = {}) {
  const run = opts.run || runTestFiles;
  const countsPath = opts.countsPath || COUNTS_PATH;
  const error = opts.error || ((line) => console.error(line));
  const log = opts.log || ((line) => console.log(line));
  if (args.length !== 1) {
    error('run-tests: --write-counts takes no other arguments, so a filtered run cannot write lower counts.');
    return 1;
  }
  // Keep the recorded skip cap. A machine that skips fewer must not lower it
  // for the machines that skip more, and a run over it does not write.
  let recordedSkipped;
  try {
    recordedSkipped = readManifest(countsPath).skipped;
  } catch {
    recordedSkipped = undefined;
  }
  let counts;
  let skipped = 0;
  const code = run(files, { maxSkipped: recordedSkipped, onCounts: (byFile, skips) => { counts = byFile; skipped = skips || 0; } });
  if (code !== 0 || !counts) {
    error('run-tests: the run did not pass cleanly. test/test-counts.json was not written.');
    return 1;
  }
  const empty = files.filter((file) => !(counts[file] > 0));
  if (empty.length > 0) {
    error(`run-tests: no tests reported for ${empty.join(', ')}. test/test-counts.json was not written.`);
    return 1;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (recordedSkipped !== undefined) skipped = recordedSkipped;
  const body = {
    about: 'Tests each gateway test file reports. run-tests.mjs fails on any difference, and on more skipped or todo tests than `skipped`. Regenerate with npm run test:counts after a clean run.',
    total,
    skipped,
    files: counts,
  };
  writeFileSync(countsPath, `${JSON.stringify(body, null, 2)}\n`);
  log(`run-tests: wrote ${relative(gatewayDir, countsPath)} (${files.length} files, ${total} tests, ${skipped} skipped).`);
  return 0;
}

const invokedDirectly = process.argv[1]
  && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) main();
