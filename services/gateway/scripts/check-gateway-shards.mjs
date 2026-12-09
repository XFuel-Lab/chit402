/**
 * Fail unless the shard records in a directory are one complete gateway run.
 *
 *   node scripts/check-gateway-shards.mjs <directory>
 *
 * The directory holds one JSON file per shard, written by run-tests.mjs when
 * RUN_TESTS_SHARD_RECORD is set. SHARD_RESULT, when set, must be "success"
 * (the workflow passes needs.gateway-shard.result). RUN_TESTS_MAX_SKIPPED
 * lowers the skip cap the same way the test run does.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkShardCoverage } from './gateway-shards.mjs';
import { readManifest, resolveSkipCap } from './run-tests.mjs';

const gatewayDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function recordsIn(dir) {
  const found = [];
  const walk = (current) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (name.endsWith('.json')) found.push(JSON.parse(readFileSync(path, 'utf8')));
    }
  };
  walk(dir);
  return found;
}

function main() {
  const dir = process.argv[2];
  if (!dir || process.argv.length !== 3) {
    console.error('gateway-shards: usage: node scripts/check-gateway-shards.mjs <directory-of-shard-records>');
    process.exitCode = 1;
    return;
  }
  let records;
  try {
    records = recordsIn(dir);
  } catch (err) {
    console.error(`gateway-shards: cannot read ${dir} (${err.message}).`);
    process.exitCode = 1;
    return;
  }
  const manifest = readManifest();
  const diskFiles = readdirSync(join(gatewayDir, 'test'))
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `test/${name}`);
  const skipCap = resolveSkipCap(manifest.skipped);
  if ('error' in skipCap) {
    console.error(skipCap.error);
    process.exitCode = 1;
    return;
  }
  const shardResult = Object.prototype.hasOwnProperty.call(process.env, 'SHARD_RESULT')
    ? process.env.SHARD_RESULT
    : undefined;
  const errors = checkShardCoverage(manifest, diskFiles, records, {
    maxSkipped: skipCap.cap,
    shardResult,
  });
  if (errors.length > 0) {
    for (const line of errors) console.error(line);
    process.exitCode = 1;
    return;
  }
  const total = Object.values(manifest.files).reduce((sum, n) => sum + n, 0);
  console.log(`gateway-shards: ${diskFiles.length} files, ${total} tests, each file once, ${skipCap.cap} skipped allowed.`);
}

main();
