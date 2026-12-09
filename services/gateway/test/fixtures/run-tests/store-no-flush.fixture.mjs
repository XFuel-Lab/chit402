// Fixture for run-tests-limits.test.mjs, not discovered by run-tests (no .test.mjs suffix).
// autoFlushMs: 0 leaves only the hourly gc interval. That interval cannot fire
// during a file, and the leak guard must not fail the test for it.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PersistentTaskStore } from '../../../src/task-store.js';

test('hourly gc timer is not a leak', () => {
  const dir = mkdtempSync(join(tmpdir(), 'leak-store-quiet-'));
  new PersistentTaskStore({ dir, persist: true, autoFlushMs: 0 });
});
