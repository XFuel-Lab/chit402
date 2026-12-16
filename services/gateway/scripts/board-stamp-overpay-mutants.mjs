/**
 * Offline mutant check for board stamp owed-row bookkeeping.
 * Gates on a passing baseline, restores the tree on exit, Ctrl-C, and SIGTERM,
 * checks file hashes after, and prints killed or survived by name.
 * Pin, hash, and corpus tests are not in this suite.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 30_000;
const tests = [
  'test/board-posts.test.mjs',
  'test/board-jobs.test.mjs',
];

const FILES = [
  'src/stamp-overpay.js',
  'src/board-posts.js',
  'src/board-jobs.js',
  'src/board-routes.js',
  'src/board-job-routes.js',
];

const originals = new Map(FILES.map((file) => [file, readFileSync(join(root, file))]));
const hashes = new Map([...originals].map(([file, buf]) => [file, createHash('sha256').update(buf).digest('hex')]));

function restore() {
  for (const [file, buf] of originals) writeFileSync(join(root, file), buf);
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

function textOf(file) {
  return readFileSync(join(root, file), 'utf8');
}

function writeText(file, text) {
  writeFileSync(join(root, file), text);
}

function parses(file, text) {
  writeText(file, text);
  const checked = spawnSync(process.execPath, ['--check', join(root, file)], { encoding: 'utf8' });
  writeText(file, originals.get(file));
  return checked.status === 0;
}

function apply(file, from, to) {
  const text = textOf(file);
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${file} matched ${JSON.stringify(from).slice(0, 80)} ${count} times`);
  const next = text.replace(from, to);
  if (!parses(file, next)) throw new Error(`${file} mutant does not parse`);
  writeText(file, next);
}

function runTests() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...tests], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        ISSUER_TEST_KEY: '1',
        ISSUER_HISTORY_TEST_ROTATION: 'true',
      },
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
      const match = out.match(/^not ok \d+ - (.+)$/m);
      resolve({ ...result, killing: match ? match[1].trim() : null });
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: 124, timedOut: true, killing: 'timeout' });
    }, TIMEOUT_MS);
    child.on('exit', (code) => finish({ code: code ?? 1, timedOut: false }));
    child.on('error', () => finish({ code: 1, timedOut: false, killing: 'spawn error' }));
  });
}

const POST_CALL = `  recordBoardStampOverpay(ledger, {
    written,
    waived,
    paidAmount: stamp?.settlement?.amount,
    payer: stamp?.settlement?.payer || stamp?.settlement?.payerWallet || null,
    paymentRef,
    taskId,
  });`;

const EARLY_CALL = `      recordBoardStampOverpay(ledger, {
        written: { ok: false, code: 'duplicate_ref' },
        waived: stamp.waived === true,
        paidAmount: stamp.settlement?.amount,
        payer: stamp.settlement?.payer || stamp.settlement?.payerWallet || null,
        paymentRef: stampRef,
      });`;

const JOB_CALL = `  recordBoardStampOverpay(ledger, {
    written: jobStamp,
    waived: stamp.waived === true,
    paidAmount: stamp.settlement?.amount,
    payer: stamp.settlement?.payer || stamp.settlement?.payerWallet || null,
    paymentRef: ref,
    taskId,
  });`;

const BID_CALL = `  recordBoardStampOverpay(ledger, {
    written: bidStamp,
    waived: stamp.waived === true,
    paidAmount: stamp.settlement?.amount,
    payer: stamp.settlement?.payer || stamp.settlement?.payerWallet || null,
    paymentRef: ref,
    taskId,
  });`;

const MARK_CALL = `  return markOverpayOwed(ledger, {
    taskId: id,
    settled,
    excess,
    payer: knownPayer,
    paymentRef: paymentRef != null ? String(paymentRef) : null,
  });`;

const mutants = [
  {
    name: 'delete the post stamp owed-row call',
    file: 'src/board-posts.js',
    from: POST_CALL,
    to: '',
    required: true,
  },
  {
    name: 'delete the post retry owed-row call',
    file: 'src/board-posts.js',
    from: EARLY_CALL,
    to: '',
    required: true,
  },
  {
    name: 'delete the job stamp owed-row call',
    file: 'src/board-jobs.js',
    from: JOB_CALL,
    to: '',
    required: true,
  },
  {
    name: 'delete the bid stamp owed-row call',
    file: 'src/board-jobs.js',
    from: BID_CALL,
    to: '',
    required: true,
  },
  {
    name: 'record when the paid amount equals the fee',
    file: 'src/stamp-overpay.js',
    from: '  if (paid <= FEE) return null;',
    to: '  if (paid < FEE) return null;',
    required: true,
  },
  {
    name: 'skip a payment above the fee',
    file: 'src/stamp-overpay.js',
    from: '  if (paid <= FEE) return null;',
    to: '  if (paid > FEE) return null;',
    required: true,
  },
  {
    name: 'record a waived stamp',
    file: 'src/stamp-overpay.js',
    from: '  if (waived === true) return null;\n',
    to: '',
    required: true,
    equivalentReason: 'A waived board stamp row is stored with collected false, and the existing helper writes nothing unless the row is collected.',
  },
  {
    name: 'swap the paid amount and the difference',
    file: 'src/stamp-overpay.js',
    from: '  const settled = paid.toString();\n  const excess = (paid - FEE).toString();',
    to: '  const settled = (paid - FEE).toString();\n  const excess = paid.toString();',
    required: true,
  },
  {
    name: 'use the paid amount as the difference',
    file: 'src/stamp-overpay.js',
    from: '  const excess = (paid - FEE).toString();',
    to: '  const excess = paid.toString();',
    required: true,
  },
  {
    name: 'use the row amount as the paid amount',
    file: 'src/stamp-overpay.js',
    from: '  const settled = paid.toString();',
    to: '  const settled = FEE.toString();',
    required: true,
  },
  {
    name: 'drop the payer',
    file: 'src/stamp-overpay.js',
    from: "  const knownPayer = typeof payer === 'string' && payer ? payer : null;",
    to: '  const knownPayer = null;',
    required: true,
  },
  {
    name: 'record on a duplicate write for a different payment',
    file: 'src/stamp-overpay.js',
    from: `  if (written.ok === true && written.duplicate === true) {
    const entry = written.entry;
    if (!samePayment(entry, paymentRef)) return null;
    if (entry.event !== 'board_stamp') return null;
    return entry.task_id || null;
  }`,
    to: `  if (written.ok === true && written.duplicate === true) {
    const entry = written.entry;
    return entry?.task_id || null;
  }`,
    required: true,
  },
  {
    name: 'swallow a state-line persist failure',
    file: 'src/stamp-overpay.js',
    from: MARK_CALL,
    to: `  try {
${MARK_CALL}
  } catch {
    return null;
  }`,
    required: true,
  },
  {
    name: 'turn a state-line persist failure into a bare 500',
    file: 'src/stamp-overpay.js',
    from: "  if (!err || err.code !== 'persist_failed') return null;",
    to: '  return null;',
    required: true,
  },
  {
    name: 'let a retry rewrite the owed amount',
    file: 'src/stamp-overpay.js',
    from: MARK_CALL,
    to: `  const entry = typeof ledger.findByTask === 'function' ? ledger.findByTask(id) : null;
  if (!entry) return null;
  entry.settled_amount = settled;
  entry.refund = { refund_status: 'owed', amount: excess, reason: 'overpaid', payer: knownPayer };
  return { ok: true };`,
    required: true,
  },
];

function catchMutant(file, route, message, suffix) {
  const hold = "      if (holdPersistFailure(res, err, req)) return;\n";
  const fail = `      return res.status(500).json({ error: 'internal', message: '${message}' });\n${suffix}`;
  mutants.push({
    name: `turn the ${route} persist failure into a bare 500`,
    file,
    from: hold + fail,
    to: fail,
    required: true,
  });
}

catchMutant('src/board-routes.js', 'post', 'Board post failed', '    }\n  });\n');
catchMutant('src/board-routes.js', 'flag', 'Board flag failed', '    }\n  });\n');
catchMutant('src/board-routes.js', 'comment', 'Board comment failed', "    }\n  });\n\n  app.post('/v1/board/posts/:id/reply'");
catchMutant('src/board-routes.js', 'reply', 'Board comment failed', "    }\n  });\n\n  app.get('/v1/board/posts/:id/comments'");
catchMutant('src/board-routes.js', 'comment flag', 'Board comment flag failed', '    }\n  });\n');
catchMutant('src/board-job-routes.js', 'job', 'Board job post failed', '    }\n  });\n');
catchMutant('src/board-job-routes.js', 'bid', 'Board bid failed', '    }\n  });\n');

const commentOrBlank = /^\s*$|^\s*\/\*|^\s*\*|^\s*\/\//;
const braceOnly = /^\s*[{}]\s*$|^\s*\}\);?\s*$/;

function pushLine(file, lineNo, fromLine, toLine, name) {
  const lines = originals.get(file).toString('utf8').split('\n');
  if (lines[lineNo - 1] !== fromLine) return;
  const nextLines = lines.slice();
  nextLines[lineNo - 1] = toLine;
  const next = nextLines.join('\n');
  if (next === lines.join('\n')) return;
  if (!parses(file, next)) return;
  if (mutants.some((item) => item.file === file && item.from === fromLine && item.to === toLine)) return;
  mutants.push({
    name,
    file,
    line: lineNo,
    from: fromLine,
    to: toLine,
    byLine: true,
  });
}

const stampLines = originals.get('src/stamp-overpay.js').toString('utf8').split('\n');
stampLines.forEach((line, index) => {
  const lineNo = index + 1;
  if (commentOrBlank.test(line) || braceOnly.test(line)) return;
  pushLine('src/stamp-overpay.js', lineNo, line, '', `delete src/stamp-overpay.js:${lineNo}`);
  const flips = [
    ['<=', '<'],
    ['<=', '>'],
    ['!==', '==='],
    ['===', '!=='],
    ['&&', '||'],
    ['||', '&&'],
    ['paid - FEE', 'paid'],
    ['paid - FEE', 'FEE'],
  ];
  for (const [fromOp, toOp] of flips) {
    if (!line.includes(fromOp)) continue;
    pushLine(
      'src/stamp-overpay.js',
      lineNo,
      line,
      line.replace(fromOp, toOp),
      `flip src/stamp-overpay.js:${lineNo} ${fromOp} to ${toOp}`,
    );
  }
});

const EQUIVALENT = new Map([
  ['delete src/stamp-overpay.js:23', 'samePayment is only called with a row, and a missing ref does not equal a stored ref'],
  ['flip src/stamp-overpay.js:23 || to &&', 'a present row does not take the empty-row return'],
  ['delete src/stamp-overpay.js:28', 'every board call passes the write result'],
  ['flip src/stamp-overpay.js:29 && to ||', 'a successful write and a same-payment duplicate both resolve to that row task id'],
  ['delete src/stamp-overpay.js:33', 'a duplicate write result is also ok, so the next branch returns the same task id'],
  ['flip src/stamp-overpay.js:36 || to &&', 'the write result task id and the caller task id match on a fresh stamp row'],
  ['delete src/stamp-overpay.js:39', 'the duplicate-ref branch runs with a ledger and a payment ref'],
  ['flip src/stamp-overpay.js:39 || to &&', 'the duplicate-ref branch runs with a ledger and a payment ref'],
  ['delete src/stamp-overpay.js:45', 'a write result that is not ok and not a duplicate ref leaves the task id empty either way'],
  ['delete src/stamp-overpay.js:70', 'the existing helper writes nothing when the task id is missing'],
  ['delete src/stamp-overpay.js:71', 'a waived board stamp row is stored uncollected, and the existing helper writes nothing unless the row is collected'],
  ['flip src/stamp-overpay.js:78 && to ||', 'an empty payer is dropped by the existing helper, which uses the row payer'],
  ['delete src/stamp-overpay.js:84', 'the stamp row already carries the payment ref, which the existing helper copies onto the state line'],
  ['flip src/stamp-overpay.js:97 && to ||', 'the state-line error carries a string payment ref on this path'],
]);

const seen = new Set();
const unique = [];
for (const mutant of mutants) {
  const key = `${mutant.file}\n${mutant.from}\n${mutant.to}`;
  if (seen.has(key)) continue;
  seen.add(key);
  unique.push(mutant);
}

restore();
restored = false;

const baseline = await runTests();
if (baseline.code !== 0) {
  console.log(`baseline failed (${baseline.code}${baseline.timedOut ? ', timed out' : ''})`);
  if (baseline.killing) console.log(`baseline killing: ${baseline.killing}`);
  restoreOnce();
  process.exit(1);
}
console.log(`baseline passed (${unique.length} mutants)`);

const killed = [];
const survived = [];
const equivalent = [];
for (const mutant of unique) {
  restored = false;
  restore();
  restored = false;
  try {
    if (mutant.byLine) {
      const lines = textOf(mutant.file).split('\n');
      lines[mutant.line - 1] = mutant.to;
      const next = lines.join('\n');
      if (!parses(mutant.file, next)) throw new Error('does not parse');
      writeText(mutant.file, next);
    } else {
      apply(mutant.file, mutant.from, mutant.to);
    }
  } catch (err) {
    survived.push({ name: mutant.name, killing: `not applied: ${err.message}` });
    console.log(`survived ${mutant.name} (not applied: ${err.message})`);
    continue;
  }
  const result = await runTests();
  const row = { name: mutant.name, killing: result.killing || (result.timedOut ? 'timeout' : 'non-zero') };
  const equivalentReason = mutant.equivalentReason || EQUIVALENT.get(mutant.name);
  if (result.code === 0 && equivalentReason) {
    equivalent.push({ ...row, reason: equivalentReason });
    console.log(`equivalent ${mutant.name}`);
  } else if (result.code === 0) {
    survived.push(row);
    console.log(`survived ${mutant.name}`);
  } else {
    killed.push(row);
    console.log(`killed ${mutant.name} :: ${row.killing}`);
  }
}

restoreOnce();
const drifted = [];
for (const [file, hash] of hashes) {
  const now = createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  if (now !== hash) drifted.push(file);
}

const scored = killed.length + survived.length;
const score = scored === 0 ? 0 : killed.length / scored;
console.log(`killed ${killed.length}`);
for (const row of killed) console.log(`  killed: ${row.name} :: ${row.killing}`);
console.log(`survived ${survived.length}`);
for (const row of survived) console.log(`  survived: ${row.name} :: ${row.killing}`);
console.log(`equivalent ${equivalent.length}`);
for (const row of equivalent) console.log(`  equivalent: ${row.name} :: ${row.reason}`);
console.log(`new/changed mutation score ${killed.length}/${scored} = ${(score * 100).toFixed(1)}%`);
console.log('ingest ineligible-row mutant: not run; the ingest path is unchanged');
if (drifted.length) {
  console.log(`hash mismatch: ${drifted.join(', ')}`);
  process.exit(1);
}
console.log('hashes match');
const requiredMiss = unique.filter((item) => item.required && !item.equivalentReason && !killed.some((row) => row.name === item.name));
if (requiredMiss.length || score < 0.9) process.exit(1);
