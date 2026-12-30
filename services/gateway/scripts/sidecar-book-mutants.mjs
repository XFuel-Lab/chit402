/**
 * Mutation check for owner book sidecar rows.
 * Each kill names its test. Syntax failures and crashes are not kills.
 * Restores every mutated file from a pristine copy and guards the tree.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('../../../apps/web/node_modules/typescript/lib/typescript.js');

const gatewayRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(gatewayRoot, '../..');
const TIMEOUT_MS = 60_000;

const FILES = [
  'services/gateway/src/sidecar-rows-book.js',
  'apps/web/src/lib/bookSidecar.mjs',
  'apps/web/src/components/BookSpendFeed.tsx',
  'apps/web/src/components/BookDetailDrawer.tsx',
  'apps/web/src/pages/Book.tsx',
];

const originals = new Map(FILES.map((file) => [file, readFileSync(join(repoRoot, file))]));
const hashes = new Map([...originals].map(([file, buf]) => [file, createHash('sha256').update(buf).digest('hex')]));

function restore() {
  for (const [file, buf] of originals) writeFileSync(join(repoRoot, file), buf);
}

let restored = false;
function restoreOnce() {
  if (restored) return;
  restored = true;
  restore();
}

process.on('SIGINT', () => { restoreOnce(); process.exit(130); });
process.on('SIGTERM', () => { restoreOnce(); process.exit(143); });
process.on('exit', () => { restoreOnce(); });

function apply(file, from, to) {
  const path = join(repoRoot, file);
  const text = readFileSync(path, 'utf8');
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${file} matched ${from.slice(0, 72)} ${count} times`);
  writeFileSync(path, text.replace(from, to));
}

function applyMutant(mutant) {
  if (Array.isArray(mutant.edits)) {
    for (const edit of mutant.edits) apply(mutant.file, edit.from, edit.to);
    return;
  }
  apply(mutant.file, mutant.from, mutant.to);
}

function nodeCheckPath(path) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', path], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    child.on('exit', (code) => finish(code === 0));
    child.on('error', () => finish(false));
  });
}

async function nodeCheck(file) {
  const path = join(repoRoot, file);
  if (!file.endsWith('.tsx')) return nodeCheckPath(path);
  const src = readFileSync(path, 'utf8');
  const transpiled = ts.transpileModule(src, {
    fileName: file,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    },
    reportDiagnostics: true,
  });
  if (transpiled.diagnostics && transpiled.diagnostics.length) return false;
  const tmp = join('/tmp', 'sidecar-book-mutant-check.mjs');
  writeFileSync(tmp, transpiled.outputText);
  return nodeCheckPath(tmp);
}

function runTests(kind) {
  const cwd = kind === 'web'
    ? join(repoRoot, 'apps/web')
    : join(repoRoot, 'services/gateway');
  const args = kind === 'web'
    ? ['--test', 'test/bookSidecar.test.mjs']
    : ['--import', './scripts/leak-guard.mjs', '--test', 'test/sidecar-book.test.mjs'];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, NODE_ENV: 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const take = (buf) => {
      out += buf.toString();
      if (out.length > 250000) out = out.slice(-120000);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, out });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: 124, timedOut: true, crashed: true });
    }, TIMEOUT_MS);
    child.on('exit', (code) => finish({ code: code ?? 1, timedOut: false, crashed: false }));
    child.on('error', () => finish({ code: 1, timedOut: false, crashed: true }));
  });
}

function killingTest(out) {
  const text = String(out || '');
  const tap = text.match(/^not ok \d+ - (.+)$/m);
  if (tap) return tap[1].trim();
  const spec = text.match(/^✖ (.+?)(?: \([\d.]+ms\))?$/m);
  return spec ? spec[1].trim() : null;
}

function isAssertionKill(result) {
  if (result.timedOut || result.crashed || result.code === 0) return false;
  const out = result.out || '';
  if (!/ERR_ASSERTION|AssertionError/.test(out)) return false;
  return Boolean(killingTest(out));
}

const mutants = [
  {
    name: 'rethrow a sidecar read error',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    edits: [
      {
        from: '    } catch (err) {\n      logUnavailable(opts, errorCode(err));\n      return unavailableBody(body);\n    }',
        to: '    } catch (err) {\n      throw err;\n    }',
      },
      {
        from: '  } catch (err) {\n    logUnavailable(opts, errorCode(err));\n    if (body && typeof body === \'object\') return unavailableBody(body);\n    return body;\n  }',
        to: '  } catch (err) {\n    throw err;\n  }',
      },
    ],
  },
  {
    name: 'log the error path with the code',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: "    log.warn({ code }, 'sidecar rows unavailable');",
    to: "    log.warn({ code, path: '/tmp/sidecar-rows/1.jsonl' }, 'sidecar rows unavailable');",
  },
  {
    name: 'keep sidecar_rows on a read failure',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  delete next.sidecar_rows;\n  next.sidecar_status = \'unavailable\';',
    to: '  next.sidecar_rows = [];\n  next.sidecar_status = \'unavailable\';',
  },
  {
    name: 'omit sidecar_status on a read failure',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  next.sidecar_status = \'unavailable\';',
    to: '  next.sidecar_status = \'ok\';',
  },
  {
    name: 'treat an invalid from date as a real bound',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  return Number.isFinite(ms) ? ms : null;',
    to: '  return ms;',
  },
  {
    name: 'drop a row exactly at from',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  if (from != null && ms < from) return false;',
    to: '  if (from != null && ms <= from) return false;',
  },
  {
    name: 'drop a row exactly at to',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  if (to != null && ms > to) return false;',
    to: '  if (to != null && ms >= to) return false;',
  },
  {
    name: 'slice the limit in append order',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  const ordered = sortByRecordTime(rows);',
    to: '  const ordered = rows;',
  },
  {
    name: 'change the evidence literal',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: "    evidence: 'sidecar_reported',",
    to: "    evidence: 'collected',",
  },
  {
    name: 'change the gateway trust tier literal',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: "export const SIDECAR_TRUST_TIER = 'reported_unverified';",
    to: "export const SIDECAR_TRUST_TIER = 'verified';",
  },
  {
    name: 'change the gateway row label',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: "export const SIDECAR_ROW_LABEL = 'Recorded by your sidecar (reported)';",
    to: "export const SIDECAR_ROW_LABEL = 'Verified';",
  },
  {
    name: 'open the store when the flag is off',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '    if (!sidecarRowsEnabled(env)) return body;',
    to: '    if (false && !sidecarRowsEnabled(env)) return body;',
  },
  {
    name: 'drop undated rows when no window is set',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '  if (from == null && to == null) return true;',
    to: '  if (from == null && to == null) return recordTimeMs(record) != null;',
  },
  {
    name: 'keep sidecar rows when evidence is collected',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: "  if (scope?.evidence && String(scope.evidence) !== 'sidecar_reported') return false;",
    to: "  if (false && scope?.evidence && String(scope.evidence) !== 'sidecar_reported') return false;",
  },
  {
    name: 'treat a missing cost as complete',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '    if (!cost) {\n      costComplete = false;\n      continue;\n    }',
    to: '    if (!cost) {\n      continue;\n    }',
  },
  {
    name: 'treat unknown tokens as zero',
    file: 'services/gateway/src/sidecar-rows-book.js',
    kind: 'gateway',
    from: '      prompt_tokens: tokenState.unknown.prompt_tokens ? null : tokenState.sum.prompt_tokens,',
    to: '      prompt_tokens: tokenState.unknown.prompt_tokens ? 0 : tokenState.sum.prompt_tokens,',
  },
  {
    name: 'change the web SIDECAR_LABEL',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "export const SIDECAR_LABEL = 'Recorded by your sidecar (reported)';",
    to: "export const SIDECAR_LABEL = 'Verified';",
  },
  {
    name: 'change the web trust tier literal',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "      trust_tier: 'reported_unverified',",
    to: "      trust_tier: 'verified',",
  },
  {
    name: 'paint a reported row as Verified',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "    label: SIDECAR_CHIP,\n    className: 'badge badge-secondary book-reported-chip',",
    to: "    label: 'Verified',\n    className: 'badge badge-green',",
  },
  {
    name: 'show a missing cost as Unknown',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "  if (!isPlainObject(cost)) return 'Not reported';",
    to: "  if (!isPlainObject(cost)) return 'Unknown';",
  },
  {
    name: 'format USD as amount plus code',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "  if (currency === 'USD') return `$${amount}`;",
    to: "  if (currency === 'USD') return `${amount} USD`;",
  },
  {
    name: 'restore the log-like summary line',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: '  const parts = [`Your sidecar reported ${total.count} ${callWord}.`];',
    to: '  const parts = [`Reported by your sidecar: ${total.count} calls`];',
  },
  {
    name: 'keep the unknown tokens clause',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: '  if (tokens.complete === true && tokens.total_tokens != null) {\n    parts.push(`${tokens.total_tokens} tokens reported.`);\n  }',
    to: '  parts.push(tokens.complete === true && tokens.total_tokens != null ? `${tokens.total_tokens} tokens reported.` : \'tokens reported: unknown\');',
  },
  {
    name: 'change the unavailable copy',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "export const SIDECAR_UNAVAILABLE = 'Sidecar rows are unavailable right now.';",
    to: "export const SIDECAR_UNAVAILABLE = 'Sidecar error';",
  },
  {
    name: 'put the Reported chip back in the amount cell',
    file: 'apps/web/src/components/BookSpendFeed.tsx',
    kind: 'web',
    from: '                    ? sidecarCostLabel(row.cost_reported)',
    to: '                    ? (<>{sidecarCostLabel(row.cost_reported)} <span className={sidecarStatus?.className}>{sidecarStatus?.label}</span></>)',
  },
  {
    name: 'use a green chip on the feed status',
    file: 'apps/web/src/components/BookSpendFeed.tsx',
    kind: 'web',
    from: 'sidecarStatus ? sidecarStatus.className : `badge ${verified ? \'badge-green\' : \'badge-orange\'}`',
    to: 'sidecarStatus ? \'badge badge-green\' : `badge ${verified ? \'badge-green\' : \'badge-orange\'}`',
  },
  {
    name: 'hide the unavailable line',
    file: 'apps/web/src/pages/Book.tsx',
    kind: 'web',
    from: '        {sidecarUnavailable ? (\n          <p className="book-sidecar-unavailable" role="status">{SIDECAR_UNAVAILABLE}</p>\n        ) : null}',
    to: '        {false && sidecarUnavailable ? (\n          <p className="book-sidecar-unavailable" role="status">{SIDECAR_UNAVAILABLE}</p>\n        ) : null}',
  },
  {
    name: 'use a green chip on the drawer status',
    file: 'apps/web/src/components/BookDetailDrawer.tsx',
    kind: 'web',
    from: 'sidecarStatus ? sidecarStatus.className : `badge ${status === \'Verified\' ? \'badge-green\' : \'badge-orange\'}`',
    to: 'sidecarStatus ? \'badge badge-green\' : `badge ${status === \'Verified\' ? \'badge-green\' : \'badge-orange\'}`',
  },
  {
    name: 'drop the reported chip beside the drawer amount',
    file: 'apps/web/src/components/BookDetailDrawer.tsx',
    kind: 'web',
    from: '              {sidecarStatus ? (\n                <>\n                  {\' \'}\n                  <span className={sidecarStatus.className}>{sidecarStatus.label}</span>\n                </>\n              ) : null}',
    to: '              {null}',
  },
  {
    name: 'allow sidecar rows into finance exports',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "      evidence: 'sidecar_reported',",
    to: "      evidence: 'collected',",
  },
  {
    name: 'treat a sidecar row as a paid collected row',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: '      collected: false,',
    to: '      collected: true,',
  },
  {
    name: 'show a sidecar amount on the payment field',
    file: 'apps/web/src/lib/bookSidecar.mjs',
    kind: 'web',
    from: "        amount: null,",
    to: "        amount: '999999',",
  },
];

const gatewayBaseline = await runTests('gateway');
if (gatewayBaseline.code !== 0) {
  console.log('gateway baseline failed');
  console.log(gatewayBaseline.out.slice(-2000));
  restoreOnce();
  process.exit(1);
}
const webBaseline = await runTests('web');
if (webBaseline.code !== 0) {
  console.log('web baseline failed');
  console.log(webBaseline.out.slice(-2000));
  restoreOnce();
  process.exit(1);
}
console.log('baseline passed');

const killed = [];
const survived = [];
const ignored = [];
for (const mutant of mutants) {
  restored = false;
  restore();
  restored = false;
  try {
    applyMutant(mutant);
  } catch (err) {
    survived.push(`${mutant.name} (not applied: ${err.message})`);
    console.log(`survived ${mutant.name} (not applied)`);
    continue;
  }
  const checked = await nodeCheck(mutant.file);
  if (!checked) {
    ignored.push(`${mutant.name} (node --check failed)`);
    console.log(`ignored ${mutant.name} (node --check failed)`);
    restore();
    continue;
  }
  const result = await runTests(mutant.kind);
  restore();
  if (isAssertionKill(result)) {
    const testName = killingTest(result.out);
    killed.push(`${mutant.name} :: ${testName}`);
    console.log(`killed ${mutant.name} :: ${testName}`);
  } else if (result.code !== 0) {
    ignored.push(`${mutant.name} (crash or timeout, not a kill)`);
    console.log(`ignored ${mutant.name} (crash or timeout, not a kill)`);
  } else {
    survived.push(mutant.name);
    console.log(`survived ${mutant.name}`);
  }
}

restoreOnce();
const drifted = [];
for (const [file, hash] of hashes) {
  const now = createHash('sha256').update(readFileSync(join(repoRoot, file))).digest('hex');
  if (now !== hash) drifted.push(file);
}
const scored = killed.length + survived.length;
const pct = scored === 0 ? 0 : (killed.length / scored) * 100;
console.log(`killed ${killed.length}`);
for (const name of killed) console.log(`  killed: ${name}`);
console.log(`survived ${survived.length}`);
for (const name of survived) console.log(`  survived: ${name}`);
console.log(`ignored ${ignored.length}`);
for (const name of ignored) console.log(`  ignored: ${name}`);
console.log(`score ${killed.length}/${scored} (${pct.toFixed(1)}%)`);
if (drifted.length) {
  console.log(`hash mismatch: ${drifted.join(', ')}`);
  process.exit(1);
}
console.log('hashes match');
if (pct < 90) process.exit(1);
process.exit(survived.length === 0 && ignored.length === 0 ? 0 : (pct >= 90 ? 0 : 1));
