// Fixture for run-tests-limits.test.mjs, not discovered by run-tests (no .test.mjs suffix).
// An unref'd interval does not hold the process open, and it used to throw only
// if the file was still alive when it fired.
import { test } from 'node:test';

test('leaves an interval', () => {
  const timer = setInterval(() => {}, 60_000);
  timer.unref();
});
