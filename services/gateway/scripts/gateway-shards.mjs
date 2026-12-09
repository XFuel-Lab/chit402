/**
 * Split the gateway suite into N disjoint shards and check that the shards
 * together ran every file once.
 *
 * This is not node's --test-shard. run-tests.mjs refuses that flag because a
 * skipped test still counts as a pass. --file-shard picks files before node
 * starts. The per-file counts still have to match test/test-counts.json, and
 * check-gateway-shards.mjs fails the job unless the shard records cover the
 * manifest exactly.
 */

/**
 * Pull `--file-shard=<index>/<count>` (1-based index) out of the runner's own
 * argv. The returned args are what may be forwarded to node. A missing or
 * malformed value throws; the process should exit before any test starts.
 * @param {string[]} args
 * @returns {{ shard: { index: number, count: number } | null, args: string[] }}
 */
export function parseFileShard(args) {
  const list = (args || []).map(String);
  const rest = [];
  let shard = null;
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i];
    const eq = token.indexOf('=');
    const rawName = (eq < 0 ? token : token.slice(0, eq)).replace(/_/g, '-');
    if (rawName !== '--file-shard') {
      rest.push(token);
      continue;
    }
    let spec = eq < 0 ? null : token.slice(eq + 1);
    if (spec === null) {
      const next = list[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('run-tests: --file-shard needs <index>/<count>, for example 1/4.');
      }
      spec = next;
      i += 1;
    }
    const parsed = parseShardSpec(spec);
    if (shard) throw new Error('run-tests: --file-shard was given twice.');
    shard = parsed;
  }
  return { shard, args: rest };
}

/**
 * @param {string} spec
 * @returns {{ index: number, count: number }}
 */
export function parseShardSpec(spec) {
  const m = /^(\d+)\/(\d+)$/.exec(String(spec ?? '').trim());
  if (!m) throw new Error(`run-tests: --file-shard=${JSON.stringify(spec)} is not <index>/<count> (for example 1/4).`);
  const index = Number(m[1]);
  const count = Number(m[2]);
  if (m[1] !== String(index) || m[2] !== String(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`run-tests: --file-shard=${m[1]}/${m[2]} is out of range. The index is 1-based and must be <= the count.`);
  }
  return { index, count };
}

/**
 * Files for one shard. `files` must already be sorted; the result is sorted
 * too. Without weights, file i goes to shard (i % count), which spreads the
 * sorted list evenly by count. With weights (milliseconds per file), longest
 * files land first and each file goes to the lightest shard. A missing weight
 * is `defaultWeight`. Ties go to the lower shard index, so the split does not
 * depend on object key order beyond the sorted file list.
 * @param {string[]} files
 * @param {number} index 1-based
 * @param {number} count
 * @param {Record<string, number> | null} [weights]
 * @param {number} [defaultWeight]
 * @returns {string[]}
 */
export function partitionFiles(files, index, count, weights = null, defaultWeight = 5000) {
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`run-tests: shard ${index}/${count} is out of range.`);
  }
  const list = files.slice();
  if (!weights) return list.filter((_, i) => i % count === index - 1);
  const ranked = list.map((file, order) => ({
    file,
    order,
    weight: Number.isFinite(weights[file]) && weights[file] > 0 ? weights[file] : defaultWeight,
  }));
  ranked.sort((a, b) => b.weight - a.weight || a.order - b.order);
  const bins = Array.from({ length: count }, () => ({ load: 0, files: [] }));
  for (const item of ranked) {
    let best = 0;
    for (let i = 1; i < bins.length; i += 1) {
      if (bins[i].load < bins[best].load) best = i;
    }
    bins[best].files.push(item.file);
    bins[best].load += item.weight;
  }
  return bins[index - 1].files.slice().sort();
}

/**
 * Errors when the shard records are not a complete, disjoint run of the suite.
 * An empty list means the records cover every on-disk file and every manifest
 * file exactly once, the reported counts match, no record failed, and the
 * skipped-test total is within the cap.
 * @param {{ files: Record<string, number>, skipped: number, total?: number }} manifest
 * @param {string[]} diskFiles paths relative to the gateway root, sorted or not
 * @param {Array<{ shard?: string, files?: string[], counts?: Record<string, number>, skipped?: Record<string, number>, exitCode?: number }>} records
 * @param {{ maxSkipped?: number, shardResult?: string }} [opts]
 * @returns {string[]}
 */
export function checkShardCoverage(manifest, diskFiles, records, opts = {}) {
  const errors = [];
  if (opts.shardResult !== undefined && opts.shardResult !== 'success') {
    errors.push(`gateway-shards: shard jobs finished with result ${JSON.stringify(opts.shardResult)}, not "success".`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    errors.push('gateway-shards: no shard records. Each shard must upload the file list and the counts it ran.');
    return errors;
  }

  /** @type {Map<number, { index: number, count: number, record: any }>} */
  const byIndex = new Map();
  let count = null;
  for (const record of records) {
    let spec;
    try {
      spec = parseShardSpec(record && record.shard);
    } catch (err) {
      errors.push(`gateway-shards: a record has no usable shard field (${err.message}).`);
      continue;
    }
    if (count === null) count = spec.count;
    else if (count !== spec.count) errors.push(`gateway-shards: records disagree on the shard count (${count} and ${spec.count}).`);
    if (byIndex.has(spec.index)) errors.push(`gateway-shards: shard ${spec.index}/${spec.count} was uploaded more than once.`);
    byIndex.set(spec.index, { ...spec, record });
    if (record.exitCode !== 0) errors.push(`gateway-shards: shard ${spec.index}/${spec.count} exited ${record.exitCode}.`);
  }
  if (count !== null) {
    for (let i = 1; i <= count; i += 1) {
      if (!byIndex.has(i)) errors.push(`gateway-shards: shard ${i}/${count} did not upload a record.`);
    }
  }

  const disk = new Set(diskFiles);
  const manifestFiles = manifest && manifest.files ? manifest.files : {};
  /** @type {Map<string, string>} */
  const owner = new Map();
  let skipped = 0;
  let reported = 0;
  for (const { index, count: n, record } of byIndex.values()) {
    const seenHere = new Set();
    const files = Array.isArray(record.files) ? record.files : [];
    for (const file of files) {
      if (seenHere.has(file)) {
        errors.push(`gateway-shards: shard ${index}/${n} lists ${file} twice.`);
        continue;
      }
      seenHere.add(file);
      if (owner.has(file)) errors.push(`gateway-shards: ${file} ran in shard ${owner.get(file)} and again in shard ${index}/${n}.`);
      else owner.set(file, `${index}/${n}`);
    }
    const counts = record.counts && typeof record.counts === 'object' ? record.counts : {};
    for (const file of files) {
      const want = manifestFiles[file];
      const got = counts[file];
      if (!disk.has(file)) errors.push(`gateway-shards: shard ${index}/${n} ran ${file}, which is not a test file on disk.`);
      if (!Object.prototype.hasOwnProperty.call(manifestFiles, file)) {
        errors.push(`gateway-shards: shard ${index}/${n} ran ${file}, which is not in test/test-counts.json.`);
        continue;
      }
      if (!Number.isInteger(got)) {
        errors.push(`gateway-shards: ${file} has no reported count in shard ${index}/${n} (expected ${want}).`);
      } else if (got !== want) {
        errors.push(`gateway-shards: ${file} reported ${got} tests in shard ${index}/${n}; test/test-counts.json expects ${want}.`);
        reported += got;
      } else {
        reported += got;
      }
    }
    const skipMap = record.skipped && typeof record.skipped === 'object' ? record.skipped : {};
    for (const value of Object.values(skipMap)) skipped += Number.isInteger(value) ? value : 0;
  }

  for (const file of Object.keys(manifestFiles)) {
    if (!disk.has(file)) errors.push(`gateway-shards: test/test-counts.json lists ${file}, which is not on disk.`);
    if (!owner.has(file)) errors.push(`gateway-shards: ${file} did not run in any shard.`);
  }
  for (const file of disk) {
    if (!Object.prototype.hasOwnProperty.call(manifestFiles, file)) {
      if (!owner.has(file)) errors.push(`gateway-shards: ${file} is on disk but not in test/test-counts.json, and no shard ran it.`);
    } else if (!owner.has(file)) {
      errors.push(`gateway-shards: ${file} is on disk but no shard ran it.`);
    }
  }

  const expectedTotal = Number.isInteger(manifest.total)
    ? manifest.total
    : Object.values(manifestFiles).reduce((sum, n) => sum + n, 0);
  if (reported !== expectedTotal) {
    errors.push(`gateway-shards: shards reported ${reported} tests; test/test-counts.json total is ${expectedTotal}.`);
  }

  const cap = opts.maxSkipped !== undefined ? opts.maxSkipped : manifest.skipped;
  if (Number.isInteger(cap) && skipped > cap) {
    errors.push(`gateway-shards: shards skipped ${skipped} tests, more than the ${cap} allowed.`);
  }
  return errors;
}
