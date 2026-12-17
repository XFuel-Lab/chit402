/**
 * Offline mutant check for the public anchor row.
 * Restores the tree on exit, Ctrl-C, and SIGTERM.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 45_000;
const tests = [
  'test/v13-public-anchor.test.mjs',
  'test/payment-header-redact.test.mjs',
];

const FILES = [
  'src/v13-issue.js',
  'src/server.js',
  'src/logger.js',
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

function apply(file, from, to) {
  const path = join(root, file);
  const text = readFileSync(path, 'utf8');
  const count = text.split(from).length - 1;
  if (count !== 1) throw new Error(`${file} matched ${from.slice(0, 60)} ${count} times`);
  writeFileSync(path, text.replace(from, to));
}

function runTests() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', ...tests], { cwd: root, stdio: 'ignore' });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: 124, timedOut: true });
    }, TIMEOUT_MS);
    child.on('exit', (code) => finish({ code: code ?? 1, timedOut: false }));
    child.on('error', () => finish({ code: 1, timedOut: false }));
  });
}

const PENDING_BODY = "body: { state: 'pending_anchor', finality: 'pending', pending_id: row.pendingId },";

const mutants = [
  {
    name: 'show refund_owed on the public view',
    file: 'src/v13-issue.js',
    from: PENDING_BODY,
    to: "body: { state: 'refund_owed', finality: 'pending', pending_id: row.pendingId },",
  },
  {
    name: 'leak the hour on the public view',
    file: 'src/v13-issue.js',
    from: PENDING_BODY,
    to: "body: { state: 'pending_anchor', finality: 'pending', pending_id: row.pendingId, hourStart: row.hourStart },",
  },
  {
    name: 'spread the row into the public JSON',
    file: 'src/v13-issue.js',
    from: PENDING_BODY,
    to: "body: { ...row, state: 'pending_anchor', finality: 'pending', pending_id: row.pendingId },",
  },
  {
    name: 'use the row finality on the public view',
    file: 'src/v13-issue.js',
    from: PENDING_BODY,
    to: "body: { state: 'pending_anchor', finality, pending_id: row.pendingId },",
  },
  {
    name: 'drop finality from the public view',
    file: 'src/v13-issue.js',
    from: PENDING_BODY,
    to: "body: { state: 'pending_anchor', pending_id: row.pendingId },",
  },
  {
    name: 'drop the ID line',
    file: 'src/v13-issue.js',
    from: '  return `ID ${pendingId}`;',
    to: '  return pendingId;',
  },
  {
    name: 'drop the payer file line',
    file: 'src/v13-issue.js',
    from: "    `${PUBLIC_VERIFY_CMD} (the payer holds the file)`,\n",
    to: '',
  },
  {
    name: 'read the intake for a legacy id',
    file: 'src/v13-issue.js',
    from: '  if (!gatePendingId(receiptId)) return null;\n',
    to: '',
  },
  {
    name: 'parse the intake a second time',
    file: 'src/v13-issue.js',
    from: '  return leafOnLeaves(loaded.leaves, receiptId);\n',
    to: '  readIntakeLeaves(dir);\n  return leafOnLeaves(loaded.leaves, receiptId);\n',
  },
  {
    name: 'leave the receipt-file placeholder unescaped',
    file: 'src/v13-issue.js',
    from: 'npx chit402-verify &lt;receipt-file&gt;',
    to: 'npx chit402-verify <receipt-file>',
  },
  {
    name: 'by-tx names a retired row',
    file: 'src/v13-issue.js',
    from: '    if (!row || houseRowRetired(row)) return false;\n',
    to: '    if (!row) return false;\n',
  },
  {
    name: 'drop the holder check',
    file: 'src/v13-issue.js',
    from: 'const holder = paymentHolder(row, paymentHeader);',
    to: 'const holder = true;',
  },
  {
    name: 'compute holder after the not_settled return',
    file: 'src/v13-issue.js',
    from: `  const holder = paymentHolder(row, paymentHeader);
  if (houseRowRetired(row)) {`,
    to: `  if (row.state === 'not_settled') {
    return {
      status: 409,
      body: attachStage({
        code: 'not_settled',
        state: 'not_settled',
        retryable: false,
        pending_id: row.pendingId,
        finality: publicFinality(row),
      }, row),
      publicClaim: publicAnchorClaim(row, false),
    };
  }
  const holder = paymentHolder(row, paymentHeader);
  if (houseRowRetired(row)) {`,
  },
  {
    name: 'by-tx redirects a non-released tx',
    file: 'src/server.js',
    from: 'if (!v13ByTxRedirectAllowed(pendingId)) return sendPublicMissing(res, wantsJson);',
    to: 'if (false) return sendPublicMissing(res, wantsJson);',
  },
  {
    name: 'by-tx gate treats an unreadable intake as released',
    file: 'src/v13-issue.js',
    from: 'if (!loaded || loaded.ok !== true || !Array.isArray(loaded.leaves)) return false;',
    to: 'if (!loaded || loaded.ok !== true || !Array.isArray(loaded.leaves)) return true;',
  },
  {
    name: 'by-tx gate treats a store throw as released',
    file: 'src/v13-issue.js',
    from: `    return releasedReceipt(runtime && runtime.store, row) != null;
  } catch {
    return false;
  }`,
    to: `    return releasedReceipt(runtime && runtime.store, row) != null;
  } catch {
    return true;
  }`,
  },
  ...[
    'req.headers["x-payment"]',
    'headers["x-payment"]',
    'res.headers["x-payment"]',
    'req.headers["payment-signature"]',
    'headers["payment-signature"]',
    'res.headers["payment-signature"]',
  ].map((path) => ({
    name: `drop LOG_REDACT path ${path}`,
    file: 'src/logger.js',
    from: `    '${path}',\n`,
    to: '',
  })),
  {
    name: 'keep the meta refresh tag',
    file: 'src/v13-issue.js',
    from: 'return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Chit402 receipt</title></head><body>${inner}</body></html>`;',
    to: 'return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="30"><title>Chit402 receipt</title></head><body>${inner}</body></html>`;',
  },
  {
    name: 'drop CSP on the page',
    file: 'src/server.js',
    from: `        if (claim.retryAfter != null) res.set('Retry-After', String(claim.retryAfter));
        res.set('Content-Security-Policy', RECEIPT_HTML_CSP);
        return res.type('html').send(html);`,
    to: `        if (claim.retryAfter != null) res.set('Retry-After', String(claim.retryAfter));
        return res.type('html').send(html);`,
  },
  {
    name: 'drop no-store on the page',
    file: 'src/server.js',
    from: `        res.status(claim.status);
        if (claim.retryAfter != null) res.set('Retry-After', String(claim.retryAfter));`,
    to: `        res.status(claim.status);
        res.set('Cache-Control', 'public');
        if (claim.retryAfter != null) res.set('Retry-After', String(claim.retryAfter));`,
  },
  {
    name: 'make the public page differ from the JSON',
    file: 'src/v13-issue.js',
    from: "    'Chit402 reports this payment has no anchored receipt yet.',\n",
    to: "    'Chit402 reports this payment has no anchored receipt yet. refund overdue',\n",
  },
  {
    name: 'delete the production call to the public builder',
    file: 'src/v13-issue.js',
    from: 'const claim = publicAnchorClaim(row, !!released);',
    to: 'const claim = null;',
  },
];

const baseline = await runTests();
if (baseline.code !== 0) {
  console.log(`baseline failed (${baseline.code}${baseline.timedOut ? ', timed out' : ''})`);
  restoreOnce();
  process.exit(1);
}
console.log('baseline passed');

const killed = [];
const survived = [];
for (const mutant of mutants) {
  restored = false;
  restore();
  restored = false;
  try {
    apply(mutant.file, mutant.from, mutant.to);
  } catch (err) {
    survived.push(`${mutant.name} (not applied: ${err.message})`);
    continue;
  }
  const result = await runTests();
  if (result.code === 0) survived.push(mutant.name);
  else killed.push(`${mutant.name}${result.timedOut ? ' (timeout)' : ''}`);
  console.log(`${result.code === 0 ? 'survived' : 'killed'} ${mutant.name}`);
}

restoreOnce();
const drifted = [];
for (const [file, hash] of hashes) {
  const now = createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  if (now !== hash) drifted.push(file);
}
console.log(`killed ${killed.length}`);
for (const name of killed) console.log(`  killed: ${name}`);
console.log(`survived ${survived.length}`);
for (const name of survived) console.log(`  survived: ${name}`);
if (drifted.length) {
  console.log(`hash mismatch: ${drifted.join(', ')}`);
  process.exit(1);
}
console.log('hashes match');
process.exit(survived.length === 0 ? 0 : 1);
