#!/usr/bin/env node
/**
 * Header nav mutation runner.
 * A mutant is killed only when a named test fails with ERR_ASSERTION.
 *
 * From the repo root:
 *   node apps/web/scripts/header-nav-mutants.mjs
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const webRoot = resolve(here, '..');
const repoRoot = resolve(webRoot, '../..');
const ts = require(resolve(webRoot, 'node_modules/typescript/lib/typescript.js'));

const files = {
  layout: resolve(webRoot, 'src/components/Layout.tsx'),
  css: resolve(webRoot, 'src/index.css'),
};

const pristineDir = mkdtempSync(resolve(tmpdir(), 'header-nav-pristine-'));
const pristine = {
  layout: resolve(pristineDir, 'Layout.tsx'),
  css: resolve(pristineDir, 'index.css'),
};
copyFileSync(files.layout, pristine.layout);
copyFileSync(files.css, pristine.css);
const originals = {
  layout: readFileSync(pristine.layout, 'utf8'),
  css: readFileSync(pristine.css, 'utf8'),
};
const treeBefore = gitStatus();

const mutants = [
  {
    id: 'M-open',
    file: 'layout',
    find: 'onClick={() => setMenuOpen(!menuOpen)}',
    replace: 'onClick={() => setMenuOpen(false)}',
    note: 'burger click never opens the menu',
  },
  {
    id: 'M-close',
    file: 'layout',
    find: 'onClick={() => setMenuOpen(!menuOpen)}',
    replace: 'onClick={() => setMenuOpen(true)}',
    note: 'burger click never closes the menu',
  },
  {
    id: 'M-escape',
    file: 'layout',
    find: "if (event.key === 'Escape') setMenuOpen(false);",
    replace: "if (event.key === 'Escape') setMenuOpen(true);",
    note: 'Escape leaves the menu open',
  },
  {
    id: 'M-route',
    file: 'layout',
    find: 'useEffect(() => {\n    setMenuOpen(false);\n  }, [pathname]);',
    replace: 'useEffect(() => {\n    setMenuOpen(menuOpen);\n  }, [pathname]);',
    note: 'route change leaves the menu open',
  },
  {
    id: 'M-hide',
    file: 'css',
    find: '  .header-nav { display: none; }',
    replace: '  .header-nav { display: flex; }',
    note: 'phone breakpoint keeps the desktop nav visible',
  },
];

function applyMutant(mut) {
  const original = originals[mut.file];
  if (original.split(mut.find).length - 1 !== 1) return null;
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
  copyFileSync(pristine.layout, files.layout);
  copyFileSync(pristine.css, files.css);
}

function syntaxCheck(fileKey) {
  if (fileKey === 'css') return { status: 0, out: '' };
  const src = readFileSync(files.layout, 'utf8');
  const transpiled = ts.transpileModule(src, {
    fileName: 'Layout.tsx',
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  if (transpiled.diagnostics && transpiled.diagnostics.length) {
    return { status: 1, out: transpiled.diagnostics.map((d) => String(d.messageText)).join('\n') };
  }
  return { status: 0, out: '' };
}

function runTests() {
  const ran = spawnSync(
    'node',
    ['--test', '--test-reporter=tap', 'test/headerNav.test.mjs'],
    { cwd: webRoot, encoding: 'utf8', timeout: 120000, env: { ...process.env } },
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
    if (mutated == null || mutated === originals[mut.file]) {
      results.push({ ...mut, result: 'NOT_APPLIED', killers: [] });
      console.log(`MUT ${mut.id} NOT_APPLIED ${mut.note}`);
      continue;
    }
    writeFileSync(files[mut.file], mutated);
    const checked = syntaxCheck(mut.file);
    if (checked.status !== 0) {
      restorePristine();
      results.push({ ...mut, result: 'ERROR', killers: [] });
      console.log(`MUT ${mut.id} ERROR ${mut.note} :: syntax check failed`);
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
        console.log(ran.out.slice(-1200));
      }
    }
  }
} finally {
  restorePristine();
  rmSync(pristineDir, { recursive: true, force: true });
}

const restoredLayout = readFileSync(files.layout, 'utf8');
const restoredCss = readFileSync(files.css, 'utf8');
const treeAfter = gitStatus();
if (restoredLayout !== originals.layout || restoredCss !== originals.css || treeAfter !== treeBefore) {
  console.error('DIRTY TREE');
  if (restoredLayout !== originals.layout) console.error('Layout.tsx does not match the pristine copy');
  if (restoredCss !== originals.css) console.error('index.css does not match the pristine copy');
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
