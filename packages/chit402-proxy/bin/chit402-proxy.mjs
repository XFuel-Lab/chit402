#!/usr/bin/env node
import { start } from '../src/index.js';

const code = await start({ argv: process.argv.slice(2), signals: true }).catch((err) => {
  const message = err && typeof err.message === 'string' ? err.message : 'proxy_start_failed';
  process.stderr.write(`${message}\n`);
  return 1;
});

if (typeof code === 'number') process.exit(code);
