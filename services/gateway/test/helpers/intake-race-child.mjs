/**
 * Child writer for the intake race tests. Loopback files only.
 */
import { existsSync, openSync, closeSync, writeSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { bookLeaf, openIntake, sealIntakeLines, updateLeaf } from '../../../chit-store/intake.js';

const [cmd, dir, worker, barrier, countRaw] = process.argv.slice(2);
const count = Number(countRaw);

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor(file, limitMs) {
  const deadline = Date.now() + limitMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) process.exit(2);
    pause(5);
  }
}

function refOf(prefix, n) {
  return `${prefix}${n.toString(16).padStart(2, '0')}`.padEnd(160, 'a');
}

const line = 'ab'.repeat(1024);
const caller = { bookId: 'aa'.repeat(32), token: 'book-token' };

if (cmd === 'hold') {
  const lockFile = join(dir, 'pending-intake.json.lock');
  const fd = openSync(lockFile, 'wx', 0o600);
  writeSync(fd, String(process.pid));
  closeSync(fd);
  writeFileSync(`${barrier}.held`, '1');
  waitFor(join(dir, 'release-hold'), 15000);
  unlinkSync(lockFile);
  process.exit(0);
}

writeFileSync(`${barrier}.ready.${worker}`, '1');
waitFor(barrier, 10000);

if (cmd === 'book') {
  const intake = openIntake(dir);
  for (let i = 0; i < count; i += 1) {
    const booked = bookLeaf(intake, {
      paymentRef: refOf(worker, i),
      line,
      caller,
      hourStart: 0,
    });
    if (!booked.ok) process.exit(3);
  }
  process.exit(0);
}

if (cmd === 'mix-seal') {
  for (let i = 0; i < count; i += 1) {
    const paymentRef = refOf('b', i);
    const updated = updateLeaf(dir, paymentRef, (row) => { row.mark = 1; });
    if (!updated.ok) process.exit(4);
    const sealed = sealIntakeLines(dir, [{ paymentRef, receiptId: `r${i}`, epoch: 1 }]);
    if (!sealed.ok) process.exit(5);
  }
  process.exit(0);
}

process.exit(2);
