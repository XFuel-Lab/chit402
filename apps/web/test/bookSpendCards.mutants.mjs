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
  feed: join(root, 'src/components/BookSpendFeed.tsx'),
  css: join(root, 'src/index.css'),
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
  { id: 'S5_inline_or', file: 'seller', find: 'const capLine = applySpendCardCapLine(rawCapLine, rewriteCapLine);', replace: "const capLine = rawCapLine || typeof rewriteCapLine === 'function' ? rewriteCapLine(rawCapLine) : rawCapLine;" },
  { id: 'M1_escape_key', file: 'menu', find: "key === 'Escape'", replace: "key === 'Esc'" },
  { id: 'M5_aria_true', file: 'menu', find: "return open === true ? 'true' : 'false';", replace: "return open === true ? 'false' : 'true';" },
  { id: 'M16_width_eq', file: 'menu', find: 'n <= SITE_MENU_MAX_PX', replace: 'n < SITE_MENU_MAX_PX' },
  { id: 'F1_refund_kind', file: 'feed', find: "{refund.kind === 'refund' && refund.originalId ? (", replace: "{refund.kind === 'charge' && refund.originalId ? (" },
  { id: 'F3_href_task', file: 'feed', find: 'href={verifyHref(refund.originalId as string)}', replace: 'href={verifyHref(row.task_id)}' },
  { id: 'F6_label', file: 'feed', find: '                        Original charge\n', replace: '                        Open original charge\n' },
  { id: 'F7_sample_invert', file: 'feed', find: ') : (canVerify && !canVerify(row.task_id)) ? (', replace: ') : (canVerify && canVerify(row.task_id)) ? (' },
  { id: 'F8_sample_action', file: 'feed', find: `                  ) : (canVerify && !canVerify(row.task_id)) ? (
                    <p className="book-muted book-spend-card-note">Sample row</p>
                  ) : null}
                  <div className="book-row-actions book-spend-card-actions">`, replace: `                  ) : null}
                  <div className="book-row-actions book-spend-card-actions">
                    {(canVerify && !canVerify(row.task_id)) ? (
                      <span className="book-muted">Sample row</span>
                    ) : null}` },
  { id: 'F9_href_refund', file: 'feed', find: 'href={verifyHref(refund.originalId as string)}', replace: 'href={verifyHref(refund.refundId as string)}' },
  { id: 'F2_null_original', file: 'feed', find: "{refund.kind === 'refund' && refund.originalId ? (", replace: "{refund.kind === 'refund' ? (" },
  { id: 'F4_jump_refund_row', file: 'feed', find: `                          if (onJumpToTask) {
                            event.preventDefault();
                            onJumpToTask(refund.originalId as string);
                          }`, replace: `                          if (onJumpToTask) {
                            event.preventDefault();
                            onJumpToTask(row.task_id);
                          }` },
  { id: 'F5_skip_prevent', file: 'feed', find: `                          if (onJumpToTask) {
                            event.preventDefault();
                            onJumpToTask(refund.originalId as string);
                          }`, replace: `                          if (onJumpToTask) {
                            onJumpToTask(refund.originalId as string);
                          }` },
  { id: 'F10_refund_href_charge', file: 'feed', find: 'href={verifyHref(refund.refundId as string)}', replace: 'href={verifyHref(row.task_id)}' },
  { id: 'F10_refund_href_original', file: 'feed', find: 'href={verifyHref(refund.refundId as string)}', replace: 'href={verifyHref(refund.originalId as string)}' },
  { id: 'C_note_muted', file: 'css', find: `  .book-spend-card .book-spend-card-note {
    margin: 0.16rem 0 0;
    color: var(--text-secondary);`, replace: `  .book-spend-card .book-spend-card-note {
    margin: 0.16rem 0 0;
    color: var(--text-muted);` },
  { id: 'C_action_min_height', file: 'css', find: `  .book-spend-card-actions .book-ghost-action,
  .book-spend-card .book-seller-line .book-ghost-action {
    min-height: 44px;`, replace: `  .book-spend-card-actions .book-ghost-action,
  .book-spend-card .book-seller-line .book-ghost-action {
    min-height: 32px;` },
  { id: 'C_action_nowrap', file: 'css', find: `    padding: 0.4rem 0.35rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;`, replace: `    padding: 0.4rem 0.35rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    white-space: normal;` },
  { id: 'C_action_min_width', file: 'css', find: `    min-height: 44px;
    min-width: 44px;
    max-width: 100%;
    padding: 0.4rem 0.35rem;`, replace: `    min-height: 44px;
    min-width: 24px;
    max-width: 100%;
    padding: 0.4rem 0.35rem;` },
  { id: 'C_agent_wrap', file: 'css', find: `  .book-agent-controls {
    flex-wrap: nowrap;`, replace: `  .book-agent-controls {
    flex-wrap: wrap;` },
  { id: 'C_agent_shrink', file: 'css', find: `    flex: 0 0 auto;
    flex-shrink: 0;
    min-height: 44px;
    min-width: 44px;
    padding: 0 0.65rem;`, replace: `    flex: 0 1 auto;
    flex-shrink: 1;
    min-height: 44px;
    min-width: 44px;
    padding: 0 0.65rem;` },
  { id: 'R1_sidecar_receipt', file: 'feed', find: `          const hideReceipt = sidecar || rowHidesReceipt(row);
          const refund = sidecar ? { kind: 'none' as const, label: '' } : linkedRefundInfo(row, rows);
          const expanded = spendCardIsExpanded(expandedCardId, row.task_id);`, replace: `          const hideReceipt = rowHidesReceipt(row);
          const refund = sidecar ? { kind: 'none' as const, label: '' } : linkedRefundInfo(row, rows);
          const expanded = spendCardIsExpanded(expandedCardId, row.task_id);` },
  { id: 'R2_sidecar_chip_drop', file: 'feed', find: `                <span className="book-spend-card-line3">
                  <span className={sidecarStatus ? sidecarStatus.className : \`badge \${verified ? 'badge-green' : 'badge-orange'}\`}>{status}</span>`, replace: `                <span className="book-spend-card-line3">
                  {sidecar ? null : <span className={\`badge \${verified ? 'badge-green' : 'badge-orange'}\`}>{status}</span>}` },
  { id: 'R3_cards_on_desktop', file: 'css', find: '.book-spend-cards { display: none; }', replace: '.book-spend-cards { display: flex; }' },
  { id: 'R4_sidecar_no_receipt', file: 'feed', find: '                    <p className="book-muted book-spend-card-note">No receipt</p>', replace: '                    <p className="book-muted book-spend-card-note"></p>' },
  { id: 'R5_sidecar_cost_field', file: 'feed', find: `          const amountText = sidecar
            ? sidecarCostLabel(row.cost_reported)
            : spendCardAmountText(row, hideAmount, formatSpendCardUsd);`, replace: `          const amountText = sidecar
            ? sidecarCostLabel(row.payment)
            : spendCardAmountText(row, hideAmount, formatSpendCardUsd);` },
  { id: 'R6_sidecar_verified', file: 'feed', find: `                <span className="book-spend-card-line3">
                  <span className={sidecarStatus ? sidecarStatus.className : \`badge \${verified ? 'badge-green' : 'badge-orange'}\`}>{status}</span>`, replace: `                <span className="book-spend-card-line3">
                  <span className={sidecarStatus ? sidecarStatus.className : \`badge \${verified ? 'badge-green' : 'badge-orange'}\`}>{sidecar ? 'Verified' : status}</span>` },
  { id: 'R7_sidecar_rail', file: 'feed', find: '                  {sidecar ? null : <span className="book-rail-chip">{railLabel(row.payment?.rail)}</span>}', replace: '                  <span className="book-rail-chip">{railLabel(row.payment?.rail)}</span>' },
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
  if (path.endsWith('.css')) {
    const css = readFileSync(path, 'utf8');
    let depth = 0;
    for (const ch of css) {
      if (ch === '{') depth += 1;
      if (ch === '}') depth -= 1;
      if (depth < 0) return { status: 1, stdout: '', stderr: 'unbalanced css braces' };
    }
    if (depth !== 0) return { status: 1, stdout: '', stderr: 'unbalanced css braces' };
    const dir = mkdtempSync(join(tmpdir(), 'mutant-check-'));
    const outfile = join(dir, 'mutant.mjs');
    try {
      writeFileSync(outfile, `export const css = ${JSON.stringify(css)};\n`);
      return spawnSync('node', ['--check', outfile], { encoding: 'utf8' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    '^(spend card expand|spend cards stay|spend card labels|phone card|phone agent|phone sample|Escape closes|aria-expanded|opening the menu)',
    ...behaviorTests,
  ], {
    cwd: root,
    encoding: 'utf8',
    timeout: 180000,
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
