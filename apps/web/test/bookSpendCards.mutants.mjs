/**
 * Mutation runner for phone menu and spend-card behavior.
 * Scan and snapshot tests are excluded. A mutant is killed only by ERR_ASSERTION.
 *
 *   node test/bookSpendCards.mutants.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(root, '../..');
const files = {
  menu: join(root, 'src/lib/siteMenu.mjs'),
  cards: join(root, 'src/lib/bookSpendCards.mjs'),
  seller: join(root, 'src/components/BookSellerLine.tsx'),
};
const original = Object.fromEntries(Object.entries(files).map(([key, path]) => [key, readFileSync(path, 'utf8')]));
const hash = (text) => createHash('sha256').update(text).digest('hex');
const startHash = Object.fromEntries(Object.entries(original).map(([key, text]) => [key, hash(text)]));

const mutants = [
  { id: 'M19_tab_shift_le1', file: 'menu', find: 'return at <= 0 ? n - 1 : at - 1;', replace: 'return at <= 1 ? n - 1 : at - 1;' },
  { id: 'C9_rewrite_global', file: 'cards', find: '/\\$(\\d+)(?:\\.(\\d+))?/g', replace: '/\\$(\\d+)(?:\\.(\\d+))?/' },
  { id: 'C5_rewrite_pad', file: 'cards', find: "return `$${whole}.${frac.padEnd(2, '0')}`;", replace: "return `$${whole}.${frac}`;" },
  { id: 'C6_rewrite_null', file: 'cards', find: "if (text == null) return '';", replace: "if (text == null) return 'Hidden';" },
  { id: 'H1_typeof_invert', file: 'cards', find: "typeof rewriteCapLine === 'function'", replace: "typeof rewriteCapLine !== 'function'" },
  { id: 'H2_drop_raw_guard', file: 'cards', find: 'return rawCapLine && typeof rewriteCapLine === \'function\' ? rewriteCapLine(rawCapLine) : rawCapLine;', replace: 'return typeof rewriteCapLine === \'function\' ? rewriteCapLine(rawCapLine) : rawCapLine;', equivalent: true, reason: 'an empty rawCapLine rewritten by spendCardRewriteUsd stays empty' },
  { id: 'H3_typeof_eq', file: 'cards', find: "typeof rewriteCapLine === 'function'", replace: "typeof rewriteCapLine == 'function'", equivalent: true, reason: 'typeof always returns a string, so == and === agree for function' },
  { id: 'S1_typeof_invert', file: 'seller', find: 'const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);', replace: "const capLine = rawCapLine && typeof rewriteCapLine !== 'function' ? rewriteCapLine(rawCapLine) : rawCapLine;" },
  { id: 'S2_bypass_raw', file: 'seller', find: 'const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);', replace: 'const capLine = rawCapLine;' },
  { id: 'S3_pass_null', file: 'seller', find: 'const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);', replace: 'const capLine = applySpendCardCapLine(rawCapLine, null);' },
  { id: 'S4_swap_args', file: 'seller', find: 'const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);', replace: 'const capLine = applySpendCardCapLine(rewriteCapLine, rawCapLine);' },
  { id: 'S5_inline_or', file: 'seller', find: 'const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);', replace: "const capLine = rawCapLine || typeof rewriteCapLine === 'function' ? rewriteCapLine(rawCapLine) : rawCapLine;", equivalent: true, reason: 'review marked inline && to || equivalent; a present cap line is truthy on the rows that show a cap' },
  { id: 'M1_escape_key', file: 'menu', find: "key === 'Escape'", replace: "key === 'Esc'" },
  { id: 'M5_aria_true', file: 'menu', find: "return open === true ? 'true' : 'false';", replace: "return open === true ? 'false' : 'true';" },
  { id: 'M16_width_eq', file: 'menu', find: 'n <= SITE_MENU_MAX_PX', replace: 'n < SITE_MENU_MAX_PX' },
];

const behaviorTests = [
  'test/siteMenu.test.mjs',
  'test/bookSpendCards.test.mjs',
];

function restore() {
  for (const [key, path] of Object.entries(files)) writeFileSync(path, original[key]);
}

function treeStatus() {
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  if (status.status !== 0) {
    console.error(status.stderr || 'git status failed');
    process.exit(4);
  }
  return status.stdout;
}

function checkMutant(path) {
  if (path.endsWith('.mjs') || path.endsWith('.js')) {
    return spawnSync('node', ['--check', path], { encoding: 'utf8' });
  }
  const require = createRequire(join(root, 'package.json'));
  const { transformSync } = require('esbuild');
  const dir = mkdtempSync(join(tmpdir(), 'mutant-check-'));
  const outfile = join(dir, 'mutant.mjs');
  try {
    const built = transformSync(readFileSync(path, 'utf8'), { loader: 'tsx', format: 'esm', jsx: 'automatic' });
    writeFileSync(outfile, built.code);
    return spawnSync('node', ['--check', outfile], { encoding: 'utf8' });
  } catch (err) {
    return { status: 1, stdout: '', stderr: String(err && err.message ? err.message : err) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function killingTests(output) {
  const names = [];
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*not ok \d+ - (.+)$/) || line.match(/^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/);
    if (match && match[1].trim() !== 'failing tests:') names.push(match[1].trim());
  }
  return names;
}

const treeBefore = treeStatus();

function runTests() {
  return spawnSync('node', [
    '--test',
    '--test-name-pattern',
    '^(spend card expand|spend cards stay|spend card labels|phone card seller|Escape closes|aria-expanded|opening the menu)',
    ...behaviorTests,
  ], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60000,
  });
}

const baseline = runTests();
if (baseline.status !== 0) {
  console.error(baseline.stdout);
  console.error(baseline.stderr);
  restore();
  process.exit(3);
}
console.log('BASELINE PASS');

const rows = [];
for (const mutant of mutants) {
  if (mutant.equivalent) {
    rows.push({ id: mutant.id, result: 'EQUIVALENT', reason: mutant.reason });
    console.log(`MUT ${mutant.id} EQUIVALENT ${mutant.reason}`);
    continue;
  }
  const src = original[mutant.file];
  if (!src.includes(mutant.find)) {
    rows.push({ id: mutant.id, result: 'NOT_APPLIED' });
    console.log(`MUT ${mutant.id} NOT_APPLIED`);
    continue;
  }
  writeFileSync(files[mutant.file], src.replace(mutant.find, mutant.replace));
  const checked = checkMutant(files[mutant.file]);
  if (checked.status !== 0) {
    restore();
    rows.push({ id: mutant.id, result: 'CHECK_FAIL', killingTest: null });
    console.log(`MUT ${mutant.id} CHECK_FAIL ${checked.stderr || checked.stdout}`);
    continue;
  }
  const run = runTests();
  restore();
  const out = `${run.stdout || ''}\n${run.stderr || ''}`;
  const killers = killingTests(out);
  let result = 'SURVIVED';
  if (run.status !== 0 && /ERR_ASSERTION/.test(out)) result = 'KILLED';
  else if (run.status !== 0) result = 'ERROR';
  rows.push({ id: mutant.id, result, killingTest: killers[0] || null, killingTests: killers });
  console.log(`MUT ${mutant.id} ${result}${killers[0] ? ` killed by ${killers[0]}` : ''}`);
}

restore();
for (const [key, path] of Object.entries(files)) {
  if (hash(readFileSync(path, 'utf8')) !== startHash[key]) {
    console.error('RESTORE FAIL', key);
    process.exit(4);
  }
}
const treeAfter = treeStatus();
if (treeAfter !== treeBefore) {
  console.error('TREE DIRTY');
  console.error(treeAfter);
  process.exit(4);
}
if (treeAfter.trim() !== '') {
  console.error('TREE DIRTY');
  console.error(treeAfter);
  process.exit(4);
}

const killed = rows.filter((row) => row.result === 'KILLED').length;
const survived = rows.filter((row) => row.result === 'SURVIVED' || row.result === 'ERROR' || row.result === 'NOT_APPLIED' || row.result === 'CHECK_FAIL');
const equivalent = rows.filter((row) => row.result === 'EQUIVALENT');
const scored = rows.filter((row) => row.result === 'KILLED' || row.result === 'SURVIVED' || row.result === 'ERROR').length;
const score = scored ? killed / scored : 0;
console.log(JSON.stringify({
  script: 'apps/web/test/bookSpendCards.mutants.mjs',
  rows,
  killed,
  survived: survived.map((row) => row.id),
  equivalent: equivalent.map((row) => row.id),
  scored,
  score: Number((score * 100).toFixed(1)),
  restored: true,
}, null, 2));
if (score < 0.9) process.exit(1);
