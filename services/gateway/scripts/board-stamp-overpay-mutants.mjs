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
const TIMEOUT_MS = 45_000;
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
  'src/x402-server.js',
  'src/x402-settle.js',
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

let activePid = 0;
function killGroup(pid) {
  if (!pid) return;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

process.on('SIGINT', () => { killGroup(activePid); restoreOnce(); process.exit(130); });
process.on('SIGTERM', () => { killGroup(activePid); restoreOnce(); process.exit(143); });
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
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activePid = child.pid;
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
      if (activePid === child.pid) activePid = 0;
      const match = out.match(/^not ok \d+ - (.+)$/m);
      resolve({ ...result, out, killing: match ? match[1].trim() : null });
    };
    const timer = setTimeout(() => {
      killGroup(child.pid);
      finish({ code: 124, timedOut: true, killing: 'timeout' });
    }, TIMEOUT_MS);
    child.on('exit', (code) => finish({ code: code ?? 1, timedOut: false }));
    child.on('error', () => finish({ code: 1, timedOut: false, killing: 'spawn error' }));
  });
}

const POST_CALL = `  recordOwed(ledger, stamp, stamped, stampRef);
  return postedResult(post, stampTaskId, stamp.waived === true);`;

const EARLY_CALL = `      recordOwed(ledger, stamp, { ok: false, code: 'duplicate_ref' }, stampRef);`;

const JOB_CALL = `  recordJobOwed(ledger, stamp, jobStamp, ref, taskId, actor.agent_id);
  return jobResult(job, baseUrl);`;

const BID_CALL = `  recordJobOwed(ledger, stamp, bidStamp, ref, taskId, actor.agent_id);
  return { ok: true, status: existing ? 200 : 201, body: { job: toPublicJob(job), bid_id: bid.id } };`;

const MARK_CALL = `    const recorded = markOverpayOwed(ledger, {
      taskId: id,
      settled,
      excess,
      payer: knownPayer,
      paymentRef: refText,
    });
    if (recorded && recorded.ok === true) pendingOwed.delete(id);
    return recorded;`;

const mutants = [
  {
    name: 'delete the post stamp owed-row call',
    file: 'src/board-posts.js',
    from: POST_CALL,
    to: '  return postedResult(post, stampTaskId, stamp.waived === true);',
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
    to: '  return jobResult(job, baseUrl);',
    required: true,
  },
  {
    name: 'delete the bid stamp owed-row call',
    file: 'src/board-jobs.js',
    from: BID_CALL,
    to: '  return { ok: true, status: existing ? 200 : 201, body: { job: toPublicJob(job), bid_id: bid.id } };',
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
    name: 'treat a different case as the same payment',
    file: 'src/stamp-overpay.js',
    from: '  return entry.payment_ref === String(paymentRef);',
    to: '  return String(entry.payment_ref).toLowerCase() === String(paymentRef).toLowerCase();',
    required: true,
  },
  {
    name: 'treat a payment prefix as the same payment',
    file: 'src/stamp-overpay.js',
    from: '  return entry.payment_ref === String(paymentRef);',
    to: '  return String(entry.payment_ref).startsWith(String(paymentRef));',
    required: true,
  },
  {
    name: 'treat a longer payment as the same payment',
    file: 'src/stamp-overpay.js',
    from: '  return entry.payment_ref === String(paymentRef);',
    to: '  return String(paymentRef).startsWith(String(entry.payment_ref || \'\'));',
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
    from: "  if (!err || err.code !== 'persist_failed' || err.owed_line !== true) return null;",
    to: '  return null;',
    required: true,
  },
  {
    name: 'collect a stamp on a repeat flag',
    file: 'src/board-posts.js',
    from: `  if (flaggedBefore) {
    return fail(409, 'duplicate_flag', 'This agent already flagged this post');
  }`,
    to: '  if (flaggedBefore && false) {\n  }',
    required: true,
  },
  {
    name: 'collect a stamp on a repeat comment flag',
    file: 'src/board-posts.js',
    from: `  if (flaggedBefore) {
    return fail(409, 'duplicate_flag', 'This agent already flagged this comment');
  }`,
    to: '  if (flaggedBefore && false) {\n  }',
    required: true,
  },
  {
    name: 'settle an open post-race cite',
    file: 'src/board-posts.js',
    from: `    if (posts.findByReceipt(typed.type, receiptKey)) {
      return fail(409, 'duplicate_receipt', 'This receipt already backs a post of this type');
    }`,
    to: `    if (posts.findByReceipt(typed.type, receiptKey)) {
      await collectStamp(ensureStamp);
      return fail(409, 'duplicate_receipt', 'This receipt already backs a post of this type');
    }`,
    required: true,
  },
  {
    name: 'skip the owed hold when a post insert loses the receipt',
    file: 'src/board-posts.js',
    from: `  if (!posts.tryInsert(post)) {
    const held = owedOrHold(ledger, stamp, stamped, stampRef, STAMP_OWED_HELD_MESSAGE);
    if (held) return held;
    return fail(409, 'duplicate_receipt', 'This receipt already backs a post or a confirm');
  }`,
    to: `  if (!posts.tryInsert(post)) {
    return fail(409, 'duplicate_receipt', 'This receipt already backs a post or a confirm');
  }`,
    required: true,
  },
  {
    name: 'skip the comment-not-added refusal',
    file: 'src/board-posts.js',
    from: `      if (!commentByStampTask(posts, row.task_id)) {
        return fail(409, 'comment_not_added', 'The comment was not added');
      }`,
    to: `      if (!commentByStampTask(posts, row.task_id)) {
      }`,
    required: true,
  },
  {
    name: 'drop a pending first amount after 256 later notes',
    file: 'src/board-posts.js',
    from: `  if (firstStampPaid.size >= FIRST_STAMP_CAP) return false;
  firstStampPaid.set(key, paid.toString());`,
    to: `  if (firstStampPaid.size >= FIRST_STAMP_CAP) firstStampPaid.delete(firstStampPaid.keys().next().value);
  firstStampPaid.set(key, paid.toString());`,
    required: true,
  },
  {
    name: 'ignore the first-amount ceiling',
    file: 'src/board-posts.js',
    from: '  if (firstStampPaid.size >= FIRST_STAMP_CAP) return false;\n',
    to: '  if (false && firstStampPaid.size >= FIRST_STAMP_CAP) return false;\n',
    required: true,
  },
  {
    name: 'refuse a full-map bid before the stamp row',
    file: 'src/board-jobs.js',
    from: `  noteFirstBoardStampOverpay(stamp, stamp.settlement?.paymentRef || null);
  const paidRef = !stamp.waived && stamp.settlement?.paymentRef ? String(stamp.settlement.paymentRef) : null;
  if (!stamp.waived && !paidRef) return fail(402, 'stamp_payment_required', 'Stamp payment has no ref');`,
    to: `  if (noteFirstBoardStampOverpay(stamp, stamp.settlement?.paymentRef || null) === false) {
    return fail(409, 'stamp_not_recorded', 'Bid stamp could not be written to the book');
  }
  const paidRef = !stamp.waived && stamp.settlement?.paymentRef ? String(stamp.settlement.paymentRef) : null;
  if (!stamp.waived && !paidRef) return fail(402, 'stamp_payment_required', 'Stamp payment has no ref');`,
    required: true,
  },
  {
    name: 'treat a bad paid amount as over the ceiling',
    file: 'src/board-posts.js',
    from: '  try { paid = BigInt(amount); } catch { return true; }\n',
    to: '  try { paid = BigInt(amount); } catch { return false; }\n',
    required: true,
  },
  {
    name: 'let a bad paid amount throw',
    file: 'src/board-posts.js',
    from: '  try { paid = BigInt(amount); } catch { return true; }\n',
    to: '  paid = BigInt(amount);\n',
    required: true,
  },
  {
    name: 'drop the first amount when a lost insert owed write fails',
    file: 'src/board-posts.js',
    from: `  if (!posts.tryInsert(post)) {
    const held = owedOrHold(ledger, stamp, stamped, stampRef, STAMP_OWED_HELD_MESSAGE);
    if (held) return held;
    return fail(409, 'duplicate_receipt', 'This receipt already backs a post or a confirm');
  }`,
    to: `  if (!posts.tryInsert(post)) {
    const held = owedOrHold(ledger, stamp, stamped, stampRef, STAMP_OWED_HELD_MESSAGE);
    if (held) {
      releaseFirstBoardStampAmount(stampRef);
      return held;
    }
    return fail(409, 'duplicate_receipt', 'This receipt already backs a post or a confirm');
  }`,
    required: true,
  },
  {
    name: 'forget a lost insert amount before the owed write',
    file: 'src/board-posts.js',
    from: `  if (!posts.tryInsert(post)) {
    const held = owedOrHold(ledger, stamp, stamped, stampRef, STAMP_OWED_HELD_MESSAGE);
    if (held) return held;
    return fail(409, 'duplicate_receipt', 'This receipt already backs a post or a confirm');
  }`,
    to: `  if (!posts.tryInsert(post)) {
    releaseFirstBoardStampAmount(stampRef);
    const held = owedOrHold(ledger, stamp, stamped, stampRef, STAMP_OWED_HELD_MESSAGE, { remember: false });
    if (held) return held;
    return fail(409, 'duplicate_receipt', 'This receipt already backs a post or a confirm');
  }`,
    required: true,
  },
  {
    name: 'book a lost-insert retry from its own settled amount',
    file: 'src/board-posts.js',
    from: `      const existing = postByStamp(posts, stampRef);
      recordOwed(ledger, stamp, { ok: false, code: 'duplicate_ref' }, stampRef);`,
    to: `      const existing = postByStamp(posts, stampRef);
      recordOwed(ledger, stamp, { ok: false, code: 'duplicate_ref' }, stampRef, { remember: false });`,
    required: true,
  },
  {
    name: 'refuse a full-map job before the stamp row',
    file: 'src/board-jobs.js',
    from: `  noteFirstBoardStampOverpay(stamp, stamp.settlement?.paymentRef || null);

  const paidRef = !stamp.waived && stamp.settlement?.paymentRef ? String(stamp.settlement.paymentRef) : null;`,
    to: `  if (noteFirstBoardStampOverpay(stamp, stamp.settlement?.paymentRef || null) === false) {
    return fail(409, 'stamp_not_recorded', 'Job stamp could not be written to the book');
  }

  const paidRef = !stamp.waived && stamp.settlement?.paymentRef ? String(stamp.settlement.paymentRef) : null;`,
    required: true,
  },
  {
    name: 'shorten the held stamp message',
    file: 'src/stamp-overpay.js',
    from: "export const STAMP_OWED_HELD_MESSAGE = 'Do not pay again.';\n",
    to: "export const STAMP_OWED_HELD_MESSAGE = 'Do not pay again';\n",
    required: true,
  },
  {
    name: 'empty the held stamp message',
    file: 'src/stamp-overpay.js',
    from: "export const STAMP_OWED_HELD_MESSAGE = 'Do not pay again.';\n",
    to: "export const STAMP_OWED_HELD_MESSAGE = '';\n",
    required: true,
  },
  {
    name: 'use the held text as the retry message',
    file: 'src/stamp-overpay.js',
    from: "export const STAMP_OWED_RETRY_MESSAGE = 'Do not pay again. Retry the same request without paying again.';\n",
    to: "export const STAMP_OWED_RETRY_MESSAGE = 'Do not pay again.';\n",
    required: true,
  },
  {
    name: 'collect a new stamp after the revision limit',
    file: 'src/board-jobs.js',
    from: `  if (existing && existing.revision >= 1 && !bidAlreadyPaidThisRef(existing, ensureStamp)) {
    return fail(409, 'revision_used', 'A bid can be revised once');
  }
  if (existing && existing.revision >= 1) {
    return finishHeldBidRevision(existing, ensureStamp, ledger, job, actor);
  }

  const stamp = await collectStamp(ensureStamp);`,
    to: `  const stamp = await collectStamp(ensureStamp);`,
    required: true,
  },
  {
    name: 'write a second agent amount onto the first stamp row',
    file: 'src/board-jobs.js',
    from: `  if (row && row.event === 'board_stamp' && actorId != null && row.agent_id != null
    && Number(row.agent_id) !== Number(actorId)) {
    return null;
  }
`,
    to: '',
    required: true,
  },
  {
    name: 'write the recovered job post under a different id',
    file: 'src/board-jobs.js',
    from: `    const recoveredId = typeof owner.board?.job_id === 'string' && owner.board.job_id
      ? owner.board.job_id
      : job.id;
    job.id = recoveredId;
    jobs.insert(job);`,
    to: `    const recoveredId = job.id;
    if (typeof owner.board?.job_id === 'string' && owner.board.job_id) job.id = owner.board.job_id;
    jobs.insert(job);`,
    required: true,
  },
  {
    name: 'insert the recovered job before adopting the stamp id',
    file: 'src/board-jobs.js',
    from: `    job.id = recoveredId;
    jobs.insert(job);`,
    to: `    jobs.insert(job);
    job.id = recoveredId;`,
    required: true,
  },
  {
    name: 'treat every later bid as the settled revision',
    file: 'src/board-jobs.js',
    from: 'if (existing && existing.revision >= 1 && !bidAlreadyPaidThisRef(existing, ensureStamp))',
    to: 'if (existing && existing.revision >= 1 && false)',
    required: true,
  },
  {
    name: 'leave a same-agent job retry refused when the stamp row exists',
    file: 'src/board-jobs.js',
    from: `    if (jobStamp?.code === 'duplicate_ref' && owner && Number(owner.agent_id) === Number(actor.agent_id)) {
      return recoverSameAgentJob({ jobs, ledger, actor, stamp, job, owner, paidRef, ref, baseUrl });
    }
`,
    to: '',
    required: true,
  },
  {
    name: 'treat an exact stamp as an open overpay',
    file: 'src/board-posts.js',
    from: `  if (row.board?.stamp_overpay !== true) return false;
`,
    to: '',
    required: true,
  },
  {
    name: 'record a later amount on an exact post stamp',
    file: 'src/board-posts.js',
    from: `  if (paidAboveFee(stamp) && !boardStampAcceptsOverpay(ledger, paymentRef, written)) return null;
`,
    to: '',
    required: true,
  },
  {
    name: 'record a later amount on an exact job stamp',
    file: 'src/board-jobs.js',
    from: `  if (boardStampPaidAboveFee(stamp) && !boardStampAcceptsOverpay(ledger, ref, written)) return null;
`,
    to: '',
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
  {
    name: 'lookup returns the quote instead of the settled amount',
    file: 'src/x402-settle.js',
    from: '  return { paymentRef: decision.paymentRef, amount: String(settlement.amount), payer };',
    to: '  return { paymentRef: decision.paymentRef, amount: String(rec.amount), payer };',
    required: true,
    strict: true,
  },
  {
    name: 'lookup drops the settled amount',
    file: 'src/x402-settle.js',
    from: '  return { paymentRef: decision.paymentRef, amount: String(settlement.amount), payer };',
    to: '  return { paymentRef: decision.paymentRef, payer };',
    required: true,
    strict: true,
  },
  {
    name: 'stamp attempt drops the settled amount',
    file: 'src/x402-server.js',
    from: '      settledAmount: replay.amount,\n',
    to: '',
    required: true,
    strict: true,
  },
  {
    name: 'lookup ignores the settled route',
    file: 'src/x402-settle.js',
    from: '  if (!resourceHave || !want || resourceHave !== want) return null;\n',
    to: '',
    required: true,
    strict: true,
  },
  {
    name: 'a missing stamp row rejects an overpay',
    file: 'src/board-posts.js',
    from: "  if (!row || row.event !== 'board_stamp') return true;\n",
    to: '',
    required: true,
    strict: true,
  },
  {
    name: 'recovered post omits the task id',
    file: 'src/board-jobs.js',
    from: '      taskId: `board-job-${recoveredId}`,\n',
    to: '',
    required: true,
    strict: true,
  },
  {
    name: 'recovered post names an unbound job id',
    file: 'src/board-jobs.js',
    from: 'taskId: `board-job-${recoveredId}`',
    to: 'taskId: `board-job-${id}`',
    required: true,
    strict: true,
  },
  {
    name: 'recovered post omits the board job id',
    file: 'src/board-jobs.js',
    from: "board: { job_id: recoveredId, type: 'job', phase: 'open', job_spec_hash: job.job_spec_hash }",
    to: "board: { type: 'job', phase: 'open', job_spec_hash: job.job_spec_hash }",
    required: true,
    strict: true,
  },
  {
    name: 'recovered post names an unbound board job id',
    file: 'src/board-jobs.js',
    from: 'job_id: recoveredId',
    to: 'job_id: id',
    required: true,
    strict: true,
  },
];

function catchMutant(file, route, message, suffix, holdCall = 'holdPersistFailure(res, err, req)') {
  const hold = `      if (${holdCall}) return;\n`;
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
catchMutant('src/board-routes.js', 'flag', 'Board flag failed', '    }\n  });\n', 'holdPersistFailure(res, err, req, STAMP_OWED_HELD_MESSAGE)');
catchMutant('src/board-routes.js', 'comment', 'Board comment failed', "    }\n  });\n\n  app.post('/v1/board/posts/:id/reply'");
catchMutant('src/board-routes.js', 'reply', 'Board comment failed', "    }\n  });\n\n  app.get('/v1/board/posts/:id/comments'");
catchMutant('src/board-routes.js', 'comment flag', 'Board comment flag failed', '    }\n  });\n', 'holdPersistFailure(res, err, req, STAMP_OWED_HELD_MESSAGE)');
catchMutant('src/board-job-routes.js', 'job', 'Board job post failed', '    }\n  });\n');
catchMutant('src/board-job-routes.js', 'bid', 'Board bid failed', '    }\n  });\n');

const commentOrBlank = /^\s*$|^\s*\/\*|^\s*\*|^\s*\/\//;
const braceOnly = /^\s*[{}]\s*$|^\s*\}\);?\s*$/;

function pushLine(file, lineNo, fromLine, toLine, name, extra = {}) {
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
    ...extra,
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

function coverLines(file, startText, endText) {
  const lines = originals.get(file).toString('utf8').split('\n');
  const start = lines.findIndex((line) => line.includes(startText));
  const end = lines.findIndex((line, index) => index > start && line.includes(endText));
  if (start < 0 || end < 0) throw new Error(`range ${file} ${startText}`);
  const flips = [
    ['!==', '==='],
    ['===', '!=='],
    ['&&', '||'],
    ['||', '&&'],
  ];
  for (let index = start; index < end; index += 1) {
    const line = lines[index];
    const lineNo = index + 1;
    if (commentOrBlank.test(line) || braceOnly.test(line)) continue;
    pushLine(file, lineNo, line, '', `delete ${file}:${lineNo}`, { strict: true });
    for (const [fromOp, toOp] of flips) {
      if (!line.includes(fromOp)) continue;
      pushLine(
        file,
        lineNo,
        line,
        line.replace(fromOp, toOp),
        `flip ${file}:${lineNo} ${fromOp} to ${toOp}`,
        { strict: true },
      );
    }
  }
}

coverLines('src/x402-settle.js', 'export function settledReplayDecision', 'export async function sweepSolanaHolds');
coverLines('src/x402-server.js', 'export function withStampAttempt', 'Price a task in USDC');
coverLines('src/board-posts.js', 'export function boardStampAcceptsOverpay', 'function recordOwed');

const EQUIVALENT = new Map([
  ['delete src/stamp-overpay.js:37', 'samePayment is only called with a row, and a missing ref does not equal a stored ref'],
  ['flip src/stamp-overpay.js:37 || to &&', 'a present row does not take the empty-row return'],
  ['delete src/stamp-overpay.js:63', 'every board call passes the write result'],
  ['flip src/stamp-overpay.js:64 && to ||', 'a successful write and a same-payment duplicate both resolve to that row task id'],
  ['delete src/stamp-overpay.js:68', 'a duplicate write result is also ok, so the next branch returns the same task id'],
  ['delete src/stamp-overpay.js:74', 'the duplicate-ref branch runs with a ledger and a payment ref'],
  ['flip src/stamp-overpay.js:74 || to &&', 'the duplicate-ref branch runs with a ledger and a payment ref'],
  ['delete src/stamp-overpay.js:80', 'a write result that is not ok and not a duplicate ref leaves the task id empty either way'],
  ['delete src/stamp-overpay.js:105', 'the existing helper writes nothing when the task id is missing'],
  ['delete src/stamp-overpay.js:106', 'a waived board stamp row is stored uncollected, and the existing helper writes nothing unless the row is collected'],
  ['flip src/stamp-overpay.js:118 && to ||', 'an empty payer is dropped by the existing helper, which uses the row payer'],
  ['delete src/stamp-overpay.js:127', 'the stamp row already carries the payment ref, which the existing helper copies onto the state line'],
  ['flip src/stamp-overpay.js:149 && to ||', 'the state-line error carries a string payment ref on this path'],
  ['delete src/stamp-overpay.js:28', 'callers pass a stamp task id'],
  ['delete src/stamp-overpay.js:53', 'a waived stamp has no digit amount, so the next check returns'],
  ['flip src/stamp-overpay.js:129 && to ||', 'the helper returns an object, so the pending entry is still dropped'],
  ['delete src/stamp-overpay.js:130', 'the owed line is already written; recordOwed and recordJobOwed use this return only to drop the in-memory first-amount key, which the ledger does not read'],
  ['flip src/stamp-overpay.js:132 && to ||', 'the hold still requires a state-line persist failure'],
  ['delete src/stamp-overpay.js:133', 'the only throw after the pending entry is stored is the state-line persist failure, which keeps it'],
  ['flip src/stamp-overpay.js:147 || to &&', 'a caught error is an object, and the hold still requires the owed-line flag'],
  ['delete src/stamp-overpay.js:159', 'the hold handle does not throw on this path, so the fallback is not used'],
  ['delete src/x402-settle.js:522', 'an empty or non-string header has no digest, so the hash check returns null'],
  ['flip src/x402-settle.js:522 || to &&', 'an empty or non-string header has no digest, so the hash check returns null'],
  ['flip src/x402-settle.js:532 || to &&', 'the remaining route inequality still rejects a different path'],
  ['delete src/x402-settle.js:534', 'a challenge amount with no issued units fails the quote comparison'],
  ['flip src/x402-server.js:131 || to &&', 'the route comparison uses the path, so dropping the base from the resource string still matches'],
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
  const asserted = /code:\s*'ERR_ASSERTION'/.test(result.out || '') || /AssertionError/.test(result.out || '');
  const threw = !asserted && /(?:TypeError|ReferenceError)/.test(result.out || '');
  if (result.code === 0 && equivalentReason) {
    equivalent.push({ ...row, reason: equivalentReason });
    console.log(`equivalent ${mutant.name}`);
  } else if (result.code === 0) {
    survived.push(row);
    console.log(`survived ${mutant.name}`);
  } else if (threw) {
    survived.push({ ...row, killing: `throw survivor: ${row.killing}` });
    console.log(`survived ${mutant.name} (throw, not an assertion) :: ${row.killing}`);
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
console.log(`strict mutation score ${killed.length}/${scored} = ${(score * 100).toFixed(1)}% (${survived.length} survived, ${equivalent.length} equivalent)`);
console.log('TypeError and ReferenceError deaths are counted as survivors');
console.log('the ingest path is tracked separately');
if (drifted.length) {
  console.log(`hash mismatch: ${drifted.join(', ')}`);
  process.exit(1);
}
console.log('hashes match');
const requiredMiss = unique.filter((item) => item.required && !item.equivalentReason && !killed.some((row) => row.name === item.name));
if (requiredMiss.length) {
  for (const item of requiredMiss) console.log(`required survived: ${item.name}`);
}
if (requiredMiss.length || score < 0.9) process.exit(1);
