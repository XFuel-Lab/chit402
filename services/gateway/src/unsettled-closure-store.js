/**
 * Append-only unsettled-closure side store.
 *
 * Writes `unsettled-closure.jsonl` beside `usage-settled.jsonl`. Never writes
 * inside the book ledger. Reads never create or open the file when the flag
 * is OFF. Terminal rows are never rewritten; corrections append a new row
 * with `supersedes`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  unsettledClosureEnabled,
  validateClosureRow,
  validateClosureTransition,
  projectClosureRowForBook,
  summarizeClosureRows,
} from './unsettled-closure.js';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

let openCount = 0;

export function closureStoreOpenCount() {
  return openCount;
}

export function resetClosureStoreOpenCount() {
  openCount = 0;
}

function envOf(opts) {
  return opts?.env || process.env;
}

export function defaultUnsettledClosureFile(ledgerDir = null) {
  if (ledgerDir) return path.join(String(ledgerDir), 'unsettled-closure.jsonl');
  const fromEnv = process.env.CHIT_UNSETTLED_CLOSURE_FILE;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  const agents = process.env.AGENTS_DIR;
  if (typeof agents === 'string' && agents.trim() !== '') {
    return path.join(path.resolve(agents.trim()), 'unsettled-closure.jsonl');
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/agents/unsettled-closure.jsonl');
}

export function resolveUnsettledClosureFile(opts = {}) {
  if (opts.file != null && String(opts.file).trim() !== '') return path.resolve(String(opts.file));
  return defaultUnsettledClosureFile(opts.ledgerDir || null);
}

function noteOpen() {
  openCount += 1;
}

export function readUnsettledClosureRows(opts = {}) {
  if (!unsettledClosureEnabled(envOf(opts))) return [];
  const file = resolveUnsettledClosureFile(opts);
  let text;
  try {
    noteOpen();
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      // Skip a corrupt line; the journal stays append-only.
    }
  }
  if (opts.agentId != null) {
    const id = Number(opts.agentId);
    return rows.filter((row) => Number(row.agent_id) === id);
  }
  return rows;
}

function tipForAttempt(rows, nextRow) {
  const attempt = nextRow.attempt_ref || nextRow.attempt_id || null;
  let tip = null;
  for (const row of rows) {
    if (nextRow.supersedes && row.closure_id === nextRow.supersedes) {
      tip = row;
      continue;
    }
    if (attempt && (row.attempt_ref === attempt || row.attempt_id === attempt)) {
      tip = row;
    }
  }
  return tip;
}

export function appendUnsettledClosureRow(row, opts = {}) {
  if (!unsettledClosureEnabled(envOf(opts))) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const checked = validateClosureRow(row);
  if (!checked.ok) return { ok: false, status: 400, error: 'invalid_closure_row', errors: checked.errors };

  const existing = readUnsettledClosureRows({ ...opts, agentId: row.agent_id });
  const tip = tipForAttempt(existing, row);
  if (tip) {
    const transition = validateClosureTransition(tip, row);
    if (!transition.ok) {
      return { ok: false, status: 409, error: transition.reason || 'invalid_closure_transition' };
    }
  }

  const file = resolveUnsettledClosureFile(opts);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  noteOpen();
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: FILE_MODE });
  return { ok: true, row };
}

export function projectUnsettledBookFields(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const projected = list.map((row) => projectClosureRowForBook(row));
  return {
    unsettled_summary: summarizeClosureRows(list),
    unsettled_rows: projected,
  };
}

export function unsettledClosureFileExists(opts = {}) {
  const file = resolveUnsettledClosureFile(opts);
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
