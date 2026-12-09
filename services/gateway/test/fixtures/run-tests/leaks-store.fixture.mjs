// Fixture for run-tests-limits.test.mjs, not discovered by run-tests (no .test.mjs suffix).
// Default PersistentTaskStore starts a 10s flush interval and a 1h gc interval.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PersistentTaskStore } from '../../../src/task-store.js';

test('leaves a task store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'leak-store-'));
  new PersistentTaskStore({ dir, persist: true });
});

test('destroy stops the store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'leak-store-clean-'));
  const store = new PersistentTaskStore({ dir, persist: true, autoFlushMs: 0 });
  store.destroy();
});
