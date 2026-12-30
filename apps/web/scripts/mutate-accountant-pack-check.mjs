#!/usr/bin/env node
/**
 * Accountant Pack checker mutation runner.
 * A mutant is killed only when a named test fails with ERR_ASSERTION.
 *
 * From the repo root:
 *   node apps/web/scripts/mutate-accountant-pack-check.mjs
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const repoRoot = resolve(webRoot, '../..');
const file = resolve(webRoot, 'src/lib/accountantPackCheck.mjs');
const pristineDir = mkdtempSync(resolve(tmpdir(), 'accountant-pack-check-pristine-'));
const pristine = resolve(pristineDir, 'accountantPackCheck.mjs');
copyFileSync(file, pristine);
const original = readFileSync(pristine, 'utf8');
const treeBefore = gitStatus();

const mutants = [
  { id: 'C01', find: 'return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;', replace: 'return raw;', note: 'BOM stays on the first header' },
  { id: 'C02', find: "const source = stripBom(text).replace(/\\r\\n/g, '\\n').replace(/\\r/g, '\\n');", replace: 'const source = stripBom(text);', note: 'CRLF stays inside CSV cells' },
  { id: 'C03', find: "if (quoted) return { ok: false, error: 'This CSV has an unclosed quote.', rows: [] };", replace: 'if (false) return { ok: false, error: \'This CSV has an unclosed quote.\', rows: [] };', note: 'unclosed quote still parses' },
  { id: 'C04', find: 'const REF_RE = /^chit:([A-Za-z0-9._-]+):(none|[0-9a-f]{16})$/;', replace: 'const REF_RE = /^chit:([A-Za-z0-9._-]+):(none|[0-9a-f]{15})$/;', note: 'leaf hash accepts 15 hex characters' },
  { id: 'C05', find: 'missingHash: match[2] === \'none\',', replace: 'missingHash: false,', note: 'none leaf is treated as a public hash' },
  { id: 'C06', find: "if (header[0] !== 'Date' || header[1] !== 'Description' || header[2] !== 'Amount') {", replace: "if (header[0] !== 'Date' || header[1] !== 'Description') {", note: 'QuickBooks amount header is ignored' },
  { id: 'C07', find: "if (header[0] !== '*Date' || header[1] !== '*Amount' || header[4] !== 'Reference') {", replace: "if (header[0] !== '*Date' || header[1] !== '*Amount') {", note: 'Xero reference header is ignored' },
  { id: 'C08', find: "if (time < 0 || amount < 0 || rail < 0) {", replace: 'if (time < 0 || amount < 0) {', note: 'weekly rail column is optional' },
  { id: 'C09', find: "if (!data || typeof data !== 'object' || !Array.isArray(data.rows)) {", replace: "if (!data || typeof data !== 'object') {", note: 'manifest without rows still parses' },
  { id: 'C10', find: "if (base === 'manifest.json') return 'manifest.json';", replace: "if (base === 'manifest.json' || base === 'book-audit.json') return 'manifest.json';", note: 'book audit is read as the manifest' },
  { id: 'C11', find: "if (!kind) {", replace: 'if (false) {', note: 'a wrong file is accepted' },
  { id: 'C12', find: "if (!entries.length) {", replace: 'if (false) {', note: 'an empty zip is accepted' },
  { id: 'C13', find: 'if (frac.length > 6) return \'\';', replace: 'if (frac.length > 8) return \'\';', note: 'seven decimal places still become atomic units' },
  { id: 'C14', find: "if (row.refund) refunds[asset] = addDecimalStrings(refunds[asset], amount);", replace: "if (row.refund) spend[asset] = addDecimalStrings(spend[asset], amount);", note: 'refunds count as spend' },
  { id: 'C15', find: "if (asset !== 'USDC' && asset !== 'USD') continue;", replace: "if (asset !== 'USDC') continue;", note: 'USD checked spend is dropped' },
  { id: 'C16', find: '&& Number(manifest.row_count) === manifest.rows.length;', replace: '&& Number(manifest.row_count) !== manifest.rows.length;', note: 'manifest row count match is inverted' },
  { id: 'C17', find: 'if (finance.rows.length !== manifest.rows.length || financeSum !== included) {', replace: 'if (finance.rows.length !== manifest.rows.length) {', note: 'bank sum mismatch is ignored' },
  { id: 'C18', find: 'if (weekly.rows.length !== manifest.rows.length + excludedCount || weeklySum !== total) {', replace: 'if (weekly.rows.length !== manifest.rows.length + excludedCount) {', note: 'weekly sum mismatch is ignored' },
  { id: 'C19', find: 'if (sample || row?.card || isCardRail(row?.rail) || parsed?.missingHash || !parsed) {', replace: 'if (sample || row?.card || isCardRail(row?.rail) || !parsed) {', note: 'missing hash still fetches a public receipt' },
  { id: 'C20', find: "if (!fetchResult || fetchResult.kind === 'missing') {", replace: "if (!fetchResult) {", note: 'a missing public receipt is not a calm no-receipt result' },
  { id: 'C21', find: "if (!got || got !== row.amountAtomic) {", replace: 'if (!got) {', note: 'receipt amount mismatch still checks out' },
  { id: 'C22', find: 'if (short && !id.toLowerCase().includes(short.toLowerCase())) {', replace: 'if (false) {', note: 'receipt id mismatch still checks out' },
  { id: 'C23', find: "if (landing.status === 404) return { kind: 'missing', receipt: null };", replace: "if (landing.status === 404) return { kind: 'ok', receipt: {} };", note: 'a missing receipt is treated as fetched' },
  { id: 'C24', find: "export const COMPLETENESS_NOTE = 'Completeness is not checked. This proves the rows shown, not that nothing is missing.';", replace: "export const COMPLETENESS_NOTE = 'All rows are complete.';", note: 'completeness note claims nothing is missing' },
  { id: 'C25', find: "if (checked) parts.push(`${checked} check out`);", replace: "if (checked) parts.push(`${checked + 1} check out`);", note: 'summary counts every row as checked' },
  { id: 'C26', find: "if (totals.spend.USD !== '0' || totals.refunds.USD !== '0') spendParts.push(moneyLabel(totals.spend.USD, 'USD'));", replace: "if (totals.spend.USD !== '0') spendParts.push(moneyLabel(totals.spend.USD, 'USDC'));", note: 'USD spend is labeled USDC' },
  { id: 'C27', find: "refund: amount !== '' && !amount.startsWith('-'),", replace: "refund: amount !== '' && amount.startsWith('-'),", note: 'spend rows are treated as refunds' },
  { id: 'C28', find: "if (USD_RAILS.has(key)) return 'USD';", replace: "if (USD_RAILS.has(key)) return 'USDC';", note: 'card rails are labeled USDC' },
  { id: 'C29', find: "const wrapped = text.match(/\\(Chit receipt (chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\\)\\s*$/);", replace: "const wrapped = text.match(/\\(Chit receipt (chit:[A-Za-z0-9._-]+:(?:none|[0-9a-f]{16}))\\)/);", note: 'QuickBooks ref can sit anywhere in the description' },
  { id: 'C30', find: "return raw.startsWith(\"'\") ? raw.slice(1) : raw;", replace: 'return raw;', note: 'formula apostrophe stays on the cell' },
  { id: 'C31', find: "export const SAMPLE_PACK_NOTE = 'This is the sample pack. Sample rows have no public receipts.';", replace: "export const SAMPLE_PACK_NOTE = '0 of 5 rows check out';", note: 'sample pack still says zero rows check out' },
  { id: 'C32', find: "if (miss.field === 'Amount') return `Amount in file ${miss.file}, receipt says ${miss.receipt}.`;", replace: "if (miss.field === 'Amount') return 'This row could not be checked against the public receipt.';", note: 'amount mismatch hides the file and receipt values' },
  { id: 'C33', find: "return `${formatted} ${asset}`;", replace: "return `-${formatted} ${asset}`;", note: 'spend amounts keep a minus sign' },
  { id: 'C34', find: 'if (weeklyRows.length) {', replace: 'if (false) {', note: 'weekly card and excluded rows are dropped from the list' },
  { id: 'C35', find: "if (fetchResult.kind !== 'ok') {", replace: "if (false) {", note: 'a lookup failure is treated as a match' },
  { id: 'C36', find: "export const STATUS_CHECKED = 'Checks out';", replace: "export const STATUS_CHECKED = 'Checked';", note: 'checked status stays the old label' },
  { id: 'C37', find: "if (cardCount > 1) return `${cardCount} card rows have no onchain receipt.`;", replace: "if (cardCount > 1) return '';", note: 'card row count is omitted from the coverage line' },
];

function applyMutant(mut) {
  if (!original.includes(mut.find)) return null;
  return original.replace(mut.find, mut.replace);
}

function assertionKillers(out) {
  const names = [];
  const re = /^not ok \d+ - (.+)$/gm;
  let hit;
  while ((hit = re.exec(out))) {
    const name = hit[1].trim();
    const rest = out.slice(hit.index + hit[0].length);
    const end = rest.search(/\n(?:ok |not ok |1\.\.)/);
    const block = end === -1 ? rest : rest.slice(0, end);
    if (/ERR_ASSERTION/.test(block) && !names.includes(name)) names.push(name);
  }
  return names;
}

function gitStatus() {
  const ran = spawnSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' });
  if (ran.status !== 0) {
    console.error('GIT STATUS FAIL');
    console.error(ran.stderr || ran.stdout || '');
    process.exit(3);
  }
  return ran.stdout;
}

function restorePristine() {
  copyFileSync(pristine, file);
}

function syntaxCheck() {
  const ran = spawnSync('node', ['--check', file], { encoding: 'utf8' });
  return { status: ran.status, out: `${ran.stdout || ''}\n${ran.stderr || ''}` };
}

function runTests() {
  const ran = spawnSync(
    'node',
    ['--test', '--test-reporter=tap', 'test/accountantPackCheck.test.mjs'],
    { cwd: webRoot, encoding: 'utf8', timeout: 60000 },
  );
  return { status: ran.status, out: `${ran.stdout || ''}\n${ran.stderr || ''}` };
}

const baseline = runTests();
if (baseline.status !== 0) {
  console.error('BASELINE FAIL');
  console.error(baseline.out.slice(-4000));
  process.exit(3);
}
console.log('BASELINE PASS');
console.log(`MUTANTS ${mutants.length}`);

const results = [];
try {
  for (const mut of mutants) {
    const mutated = applyMutant(mut);
    if (mutated == null || mutated === original) {
      results.push({ ...mut, result: 'NOT_APPLIED', killers: [] });
      console.log(`MUT ${mut.id} NOT_APPLIED ${mut.note}`);
      continue;
    }
    writeFileSync(file, mutated);
    const checked = syntaxCheck();
    if (checked.status !== 0) {
      restorePristine();
      results.push({ ...mut, result: 'ERROR', killers: [] });
      console.log(`MUT ${mut.id} ERROR ${mut.note} :: node --check failed`);
      console.log(checked.out.slice(-800));
      continue;
    }
    const ran = runTests();
    restorePristine();
    if (ran.status === 0) {
      results.push({ ...mut, result: 'SURVIVED', killers: [] });
      console.log(`MUT ${mut.id} SURVIVED ${mut.note}`);
    } else {
      const killers = assertionKillers(ran.out);
      if (killers.length) {
        results.push({ ...mut, result: 'KILLED', killers });
        console.log(`MUT ${mut.id} KILLED ${mut.note} :: ${killers[0]}`);
      } else {
        results.push({ ...mut, result: 'ERROR', killers: [] });
        console.log(`MUT ${mut.id} ERROR ${mut.note}`);
        console.log(ran.out.slice(-800));
      }
    }
  }
} finally {
  restorePristine();
  rmSync(pristineDir, { recursive: true, force: true });
}

const restored = readFileSync(file, 'utf8');
const treeAfter = gitStatus();
if (restored !== original || treeAfter !== treeBefore) {
  console.error('DIRTY TREE');
  if (restored !== original) console.error('accountantPackCheck.mjs does not match the pristine copy');
  if (treeAfter !== treeBefore) {
    console.error('git status changed during the mutation run');
    console.error(treeAfter);
  }
  process.exit(4);
}

const applied = results.filter((row) => row.result !== 'NOT_APPLIED');
const killed = applied.filter((row) => row.result === 'KILLED');
const survived = applied.filter((row) => row.result === 'SURVIVED');
const errors = applied.filter((row) => row.result === 'ERROR');
const score = applied.length ? killed.length / applied.length : 0;
console.log('\nTABLE');
console.log('id\tresult\tnote\tkiller');
for (const row of results) {
  console.log(`${row.id}\t${row.result}\t${row.note}\t${(row.killers || [])[0] || ''}`);
}
console.log(`\nSCORE ${killed.length}/${applied.length} = ${(score * 100).toFixed(1)}% killed; survived=${survived.length} error=${errors.length} not_applied=${results.filter((row) => row.result === 'NOT_APPLIED').length}`);
process.exit(score >= 0.9 && errors.length === 0 ? 0 : 1);
