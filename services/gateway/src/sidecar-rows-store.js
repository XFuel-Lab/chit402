/**
 * Append-only sidecar-row side store.
 *
 * One JSONL file per agent: `sidecar-rows/<agent_id>.jsonl` beside the book
 * ledger. Never writes `usage-settled.jsonl` and never writes a signed book
 * row. Each line is a whole stored record. Reads never create files. Flag OFF
 * never opens a sidecar file.
 *
 * Writes fsync before they succeed. A torn last line is skipped on read and
 * is not joined to the next append. A persist error fails closed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { persistFailed } from './persist-error.js';
import { sidecarRowsEnabled } from './x402-flags.js';

const AGENT_ID = /^[1-9][0-9]*$/;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
  | (fs.constants.O_NOFOLLOW ?? 0);

let openCount = 0;
let persistFailForTests = false;

export function sidecarStoreOpenCount() {
  return openCount;
}

export function resetSidecarStoreOpenCount() {
  openCount = 0;
}

/** Test hook. The next persist throws and stores nothing. */
export function setSidecarPersistFailForTests(value) {
  persistFailForTests = value === true;
}

function resolveDir(opts) {
  if (opts.ledgerDir) return path.join(String(opts.ledgerDir), 'sidecar-rows');
  const agents = process.env.AGENTS_DIR;
  if (typeof agents === 'string' && agents.trim() !== '') {
    return path.join(path.resolve(agents.trim()), 'sidecar-rows');
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/agents/sidecar-rows');
}

export function sidecarRowsFile(agentId, opts = {}) {
  const id = String(agentId);
  return AGENT_ID.test(id) ? path.join(resolveDir(opts), `${id}.jsonl`) : null;
}

function readJournal(file) {
  openCount += 1;
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return '';
    throw err;
  }
}

function corruptJournal() {
  const err = new Error('sidecar journal is corrupt');
  err.code = 'sidecar_corrupt';
  return err;
}

function parseRecords(text) {
  const raw = String(text || '');
  if (!raw) return [];
  const endsWithNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const tornTail = i === lines.length - 1 && !endsWithNewline;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      // Only an incomplete last line is a torn write. Any earlier bad line fails closed.
      if (tornTail) continue;
      throw corruptJournal();
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      if (tornTail) continue;
      throw corruptJournal();
    }
    records.push(row);
  }
  return records;
}

/** Current records for one agent. Missing file → []. Flag OFF never opens the sidecar. */
export function readSidecarRecords(agentId, opts = {}) {
  if (!sidecarRowsEnabled(opts.env || process.env)) return [];
  const file = sidecarRowsFile(agentId, opts);
  if (!file) return [];
  return parseRecords(readJournal(file));
}

function dropTornTail(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (!text || text.endsWith('\n')) return;
  const cut = text.lastIndexOf('\n');
  const tail = cut === -1 ? text : text.slice(cut + 1);
  let complete = false;
  try {
    const row = JSON.parse(tail);
    complete = !!row && typeof row === 'object' && !Array.isArray(row);
  } catch {
    complete = false;
  }
  if (complete) {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      fs.writeSync(fd, '\n', null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return;
  }
  const kept = cut === -1 ? '' : text.slice(0, cut + 1);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    fs.ftruncateSync(fd, Buffer.byteLength(kept, 'utf8'));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDir(dir) {
  let fd = null;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    /* directory fsync is best effort */
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Append records for one agent. A symlink in place of the journal is an
 * error, never a write to its target. Persist failure throws persist_failed.
 */
export function appendSidecarRecords(agentId, records, opts = {}) {
  if (!sidecarRowsEnabled(opts.env || process.env)) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const file = sidecarRowsFile(agentId, opts);
  if (!file) return { ok: false, status: 400, error: 'invalid_agent_id' };
  const list = Array.isArray(records) ? records : [];
  if (list.length === 0) return { ok: true };
  if (persistFailForTests) {
    throw persistFailed(new Error('sidecar persist forced fail'), 'sidecar-rows: persist failed');
  }
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    // Drop an incomplete last line before the append so it cannot become a corrupt middle line.
    dropTornTail(file);
    const fd = fs.openSync(file, APPEND_FLAGS, FILE_MODE);
    try {
      const body = `${list.map((row) => JSON.stringify(row)).join('\n')}\n`;
      fs.writeSync(fd, body, null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDir(dir);
    return { ok: true };
  } catch (err) {
    if (err && err.code === 'persist_failed') throw err;
    throw persistFailed(err, 'sidecar-rows: persist failed');
  }
}
