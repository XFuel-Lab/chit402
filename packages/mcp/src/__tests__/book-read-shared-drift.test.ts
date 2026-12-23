import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const committed = join(root, 'shared/book-read.mjs');
const script = join(root, 'scripts/build-book-read-shared.mjs');

test('shared/book-read.mjs matches a fresh emit from src/book-read-shared.ts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chit402-book-read-drift-'));
  const fresh = join(dir, 'book-read.mjs');
  try {
    const built = spawnSync(process.execPath, [script, '--out', fresh], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.equal(built.status, 0, built.stderr || built.stdout);
    const expected = readFileSync(committed, 'utf8');
    const actual = readFileSync(fresh, 'utf8');
    assert.equal(actual, expected);
    assert.doesNotMatch(actual, /@modelcontextprotocol\/sdk/);
    assert.doesNotMatch(actual, /from ['"]zod['"]/);
    assert.doesNotMatch(actual, /^\s*import\s/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
