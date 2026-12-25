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

function canonicalAttemptKey(value) {
  if (typeof value === 'string' && value.trim() !== '') return `s:${value.trim()}`;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const kind = typeof value.kind === 'string' ? value.kind.trim() : '';
    const pending = typeof value.pending_id === 'string' ? value.pending_id.trim() : '';
    if (!kind || !pending) return null;
    return `o:${JSON.stringify({ kind, pending_id: pending })}`;
  }
  return null;
}

function attemptOf(row) {
  const fromRef = canonicalAttemptKey(row?.attempt_ref);
  if (fromRef) return fromRef;
  return canonicalAttemptKey(row?.attempt_id);
}

function sameClosureRow(left, right) {
  if (attemptOf(left) !== attemptOf(right)) return false;
  const keys = [
    'schema',
    'closure_id',
    'agent_id',
    'close_method',
    'state',
    'closed',
    'expiry_applies',
    'supersedes',
    'reason',
    'authorization',
    'boundary',
    'consuming_evidence',
    'signed_domain',
    'read_domain',
    'nonce_bit',
    'nonce_account_value',
    'receipt_ref',
  ];
  return keys.every((key) => JSON.stringify(left?.[key] ?? null) === JSON.stringify(right?.[key] ?? null));
}

function currentTip(rows, attempt) {
  if (!attempt) return null;
  const related = rows.filter((row) => attemptOf(row) === attempt);
  const superseded = new Set(related.map((row) => row.supersedes).filter((id) => typeof id === 'string' && id !== ''));
  const tips = related.filter((row) => typeof row.closure_id === 'string' && !superseded.has(row.closure_id));
  return tips.length ? tips[tips.length - 1] : null;
}

function tipForAttempt(rows, nextRow) {
  if (typeof nextRow.supersedes === 'string' && nextRow.supersedes.trim() !== '') {
    const named = rows.find((row) => row.closure_id === nextRow.supersedes) || null;
    if (!named) return null;
    const attempt = attemptOf(named) || attemptOf(nextRow);
    const tip = currentTip(rows, attempt);
    // A correction must name the current tip. If the named row was already
    // superseded, validate against the later tip so the transition fails.
    if (tip && tip.closure_id !== named.closure_id) return tip;
    return named;
  }
  return currentTip(rows, attemptOf(nextRow));
}

export function appendUnsettledClosureRow(row, opts = {}) {
  if (!unsettledClosureEnabled(envOf(opts))) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const checked = validateClosureRow(row);
  if (!checked.ok) return { ok: false, status: 400, error: 'invalid_closure_row', errors: checked.errors };

  const attempt = attemptOf(row);
  if (!attempt) return { ok: false, status: 400, error: 'attempt_ref_required' };

  const allRows = readUnsettledClosureRows(opts);
  const duplicate = allRows.find((item) => item.closure_id === row.closure_id) || null;
  if (duplicate) {
    if (Number(duplicate.agent_id) === Number(row.agent_id) && sameClosureRow(duplicate, row)) {
      return { ok: true, idempotent: true, row: duplicate };
    }
    return { ok: false, status: 409, error: 'closure_id_conflict' };
  }

  const existing = allRows.filter((item) => Number(item.agent_id) === Number(row.agent_id));
  if (typeof row.supersedes === 'string' && row.supersedes.trim() !== '') {
    const namedAny = allRows.find((item) => item.closure_id === row.supersedes) || null;
    if (!namedAny) return { ok: false, status: 409, error: 'supersedes_unknown' };
    if (Number(namedAny.agent_id) !== Number(row.agent_id)) {
      return { ok: false, status: 409, error: 'supersedes_cross_agent' };
    }
    if (attemptOf(namedAny) !== attempt) {
      return { ok: false, status: 409, error: 'supersedes_attempt_mismatch' };
    }
    const tip = currentTip(existing, attemptOf(namedAny));
    if (!tip || tip.closure_id !== namedAny.closure_id) {
      return { ok: false, status: 409, error: 'supersedes_not_current_tip' };
    }
  }
  const tip = tipForAttempt(existing, row);
  if (!tip && existing.some((item) => attemptOf(item) === attempt)) {
    return { ok: false, status: 409, error: 'closure_tip_missing' };
  }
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
