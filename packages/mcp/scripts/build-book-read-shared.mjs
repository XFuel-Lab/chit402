#!/usr/bin/env node
/**
 * Emit the committed shared ESM module used by stdio MCP and, in PR 2, by
 * the gateway POST /mcp handler. Output has zero runtime imports.
 *
 * Usage:
 *   node scripts/build-book-read-shared.mjs
 *   node scripts/build-book-read-shared.mjs --out /tmp/book-read.mjs
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'src/book-read-shared.ts');
const defaultOut = join(root, 'shared/book-read.mjs');

function argOut() {
  const idx = process.argv.indexOf('--out');
  if (idx === -1) return defaultOut;
  const value = process.argv[idx + 1];
  if (!value) {
    console.error('build-book-read-shared: --out requires a path');
    process.exit(1);
  }
  return value;
}

function compile() {
  const dir = mkdtempSync(join(tmpdir(), 'chit402-book-read-'));
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  const result = spawnSync(
    process.execPath,
    [
      tsc,
      source,
      '--target', 'ES2022',
      '--module', 'Node16',
      '--moduleResolution', 'Node16',
      '--strict',
      '--skipLibCheck',
      '--ignoreConfig',
      '--outDir', dir,
      '--rootDir', join(root, 'src'),
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) {
    const detail = `${result.stdout || ''}${result.stderr || ''}`.trim();
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`book-read shared compile failed${detail ? `: ${detail}` : ''}`);
  }
  const emitted = readFileSync(join(dir, 'book-read-shared.js'), 'utf8');
  rmSync(dir, { recursive: true, force: true });
  if (/\bfrom\s+['"](@modelcontextprotocol\/sdk|zod)/.test(emitted) || /\brequire\(/.test(emitted)) {
    throw new Error('book-read shared output must not import the MCP SDK or zod');
  }
  if (/^\s*import\s/m.test(emitted)) {
    throw new Error('book-read shared output must have zero runtime imports');
  }
  const banner = [
    '/**',
    ' * Generated from src/book-read-shared.ts. Do not edit by hand.',
    ' * Zero runtime imports: gateway POST /mcp can load this file directly.',
    ' */',
    '',
  ].join('\n');
  const body = emitted.replace(/^export \{\};\s*$/m, '').trimEnd() + '\n';
  return banner + body;
}

const out = argOut();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, compile());
if (out === defaultOut) {
  console.error(`wrote ${out}`);
}
