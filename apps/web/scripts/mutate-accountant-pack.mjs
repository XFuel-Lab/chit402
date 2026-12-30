#!/usr/bin/env node
/**
 * Accountant Pack mutation runner.
 * A mutant is killed only when a named test fails with ERR_ASSERTION.
 *
 * From the repo root:
 *   node apps/web/scripts/mutate-accountant-pack.mjs
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const repoRoot = resolve(webRoot, '../..');
const file = resolve(webRoot, 'src/lib/accountantPack.mjs');
const pristineDir = mkdtempSync(resolve(tmpdir(), 'accountant-pack-pristine-'));
const pristine = resolve(pristineDir, 'accountantPack.mjs');
copyFileSync(file, pristine);
const original = readFileSync(pristine, 'utf8');
const treeBefore = gitStatus();

const mutants = [
  { id: 'M01', find: "humanTrustLabel(evidenceOf(row)) !== 'Checked'", replace: "humanTrustLabel(evidenceOf(row)) === 'Checked'", note: 'invert Checked trust gate' },
  { id: 'M02', find: 'if (row?.collected === false) return false;', replace: 'if (row?.collected !== false) return false;', note: 'invert collected false gate' },
  { id: 'M03', find: "if (rail === 'nano' && amount) return `${esc(amount)} nano`;", replace: "if (rail === 'nano') return `${esc(amount)} nano`;", note: 'nano row with no amount still prints nano' },
  { id: 'M04', find: 'if (!amount || !asset || !formatReportUsd(amount)) {', replace: 'if (!amount && !asset && !formatReportUsd(amount)) {', note: 'amount guard requires every field to fail' },
  { id: 'M05', find: "if (REPORT_CARD_RAILS.has(key)) return 'USD';", replace: "if (REPORT_CARD_RAILS.has(key)) return 'USDC';", note: 'label card rows as USDC' },
  { id: 'M06', find: 'if (isReturnedRefundRow(row)) refunds[asset] += BigInt(amount);', replace: 'if (isReturnedRefundRow(row)) spend[asset] += BigInt(amount);', note: 'count refunds as spend' },
  { id: 'M07', find: "const suffix = hours >= 12 ? 'PM' : 'AM';", replace: "const suffix = hours > 12 ? 'PM' : 'AM';", note: 'noon renders as AM' },
  { id: 'M08', find: 'hours = hours % 12 || 12;', replace: 'hours = hours % 12;', note: 'midnight renders as 0:xx' },
  { id: 'M09', find: "|| iso || 'Time unknown'", replace: "|| iso || ''", note: 'undated row stays blank' },
  { id: 'M10', find: 'if (spend.USDC !== 0n || refunds.USDC !== 0n || (spend.USD === 0n && refunds.USD === 0n)) {', replace: 'if (spend.USDC !== 0n || refunds.USDC !== 0n) {', note: 'empty checked total drops the USDC zero' },
  { id: 'M11', find: 'if (spend.USD !== 0n || refunds.USD !== 0n) {', replace: 'if (spend.USD !== 0n) {', note: 'USD refund with no USD spend drops the USD total' },
  { id: 'M12', find: "if (max <= 0) return '';", replace: "if (max < 0) return '';", note: 'zero clip room keeps seller text' },
  { id: 'M13', find: "if (max === 1) return '…';", replace: "if (max === 1) return '';", note: 'ellipsis clip drops the mark' },
  { id: 'M14', find: 'if (value.length <= max) return value;', replace: 'if (value.length < max) return value;', note: 'clip fields that already fit' },
  { id: 'M15', find: "if (seller.length + ' cost center '.length < room) {", replace: "if (seller.length + ' cost center '.length <= room) {", note: 'cost center label consumes the last free character' },
  { id: 'M16', find: 'if (!costCenter) return clipMemoField(seller, room);\n  const body = `${seller} cost center ${costCenter}`;', replace: 'if (!costCenter) return seller;\n  const body = `${seller} cost center ${costCenter}`;', note: 'seller with no cost center is not clipped' },
  { id: 'M17', find: 'QB_DESCRIPTION_MAX = 255', replace: 'QB_DESCRIPTION_MAX = 254', note: 'QB description cap off by one' },
  { id: 'M18', find: 'if (room < 0) return null;', replace: 'if (room <= 0) return null;', note: 'zero clip room drops the receipt URL' },
  { id: 'M19', find: "const withUrl = fitQuickbooksDescription(head, seller, costCenter, `${url ? ` ${url}` : ''}${wrapped}`);", replace: 'const withUrl = fitQuickbooksDescription(head, seller, costCenter, wrapped);', note: 'drop receipt URL from capped description' },
  { id: 'M20', find: 'const withoutUrl = fitQuickbooksDescription(head, seller, costCenter, wrapped);', replace: 'const withoutUrl = fitQuickbooksDescription(head, seller, costCenter, url ? ` ${url}` : wrapped);', note: 'keep the URL when the ref and URL exceed 255' },
  { id: 'M21', find: "const wrapped = ` (Chit receipt ${ref})`;", replace: 'const wrapped = ` (${ref})`;', note: 'drop Chit receipt wrapper' },
  { id: 'M22', find: "if (row?.act !== 'refund') return false;", replace: "if (row?.act === 'refund') return false;", note: 'invert returned refund detection' },
  { id: 'M23', find: "if (skip === 'refund_owed' && String(outflow).startsWith('-')) return String(outflow).slice(1);", replace: "if (skip === 'refund_owed' || String(outflow).startsWith('-')) return String(outflow).slice(1);", note: 'strip minus for every skip class' },
  { id: 'M24', find: "a { color: #007a96; text-decoration: none; }", replace: "a { color: #0095b8; text-decoration: none; }", note: 'restore low-contrast link color' },
  { id: 'M25', find: '@media (max-width: 768px)', replace: '@media (max-width: 639px)', note: 'leave 768 on the narrow table' },
  { id: 'M26', find: 'td.receipt-cell { min-width: 16rem; }', replace: 'td.receipt-cell { min-width: 4rem; }', note: 'shrink receipt column' },
  { id: 'M27', find: "const shownRef = missingHash ? ref.slice(0, -':none'.length) : ref;", replace: 'const shownRef = ref;', note: 'weekly report keeps the :none suffix' },
  { id: 'M28', find: "const hashNote = missingHash ? '<span class=\"hash-note\">no log hash</span>' : '';", replace: "const hashNote = '';", note: 'missing hash note is omitted' },
  { id: 'M29', find: "if (!rowShowsVerifiedCheck(row)) continue;", replace: "if (rowShowsVerifiedCheck(row)) continue;", note: 'total unchecked rows only' },
  { id: 'M30', find: "return amount != null && amount !== '0';", replace: "return amount != null || amount !== '0';", note: 'zero amount still checks' },
  { id: 'M31', find: 'if (!amount || !asset || !formatReportUsd(amount)) {', replace: 'if (!amount || !formatReportUsd(amount)) {', note: 'unknown rail with an amount skips Amount not checked' },
  { id: 'M32', find: '  if (url) {\n    const withoutUrl = fitQuickbooksDescription(head, seller, costCenter, wrapped);\n    if (withoutUrl) return withoutUrl;\n  }\n', replace: '', note: 'no-URL fallback branch is removed' },
  { id: 'M33', find: '    if (withoutUrl) return withoutUrl;', replace: '    if (withoutUrl) return null;', note: 'no-URL fallback does not return the wrapped description' },
  { id: 'M34', find: '  const keptRef = fitQuickbooksDescription(head, seller, costCenter, refTail);', replace: "  const keptRef = fitQuickbooksDescription('', seller, costCenter, refTail);", note: 'kept-ref fallback drops the Paid prefix' },
  { id: 'M35', find: '  if (!costCenter) return clipMemoField(seller, room);', replace: '  if (!costCenter) return clipMemoField(seller, room - 1);', note: 'seller with no cost center clips one character too many' },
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
    [
      '--test',
      '--test-reporter=tap',
      'test/accountantFinanceExport.test.mjs',
      'test/accountantFinanceExportHardening.test.mjs',
      'test/weeklyBook.test.mjs',
      'test/sampleTreasury.test.mjs',
    ],
    { cwd: webRoot, encoding: 'utf8', timeout: 60000, env: { ...process.env, TZ: 'America/New_York' } },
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
  if (restored !== original) console.error('accountantPack.mjs does not match the pristine copy');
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
process.exit(score === 1 && errors.length === 0 && survived.length === 0 ? 0 : 1);
