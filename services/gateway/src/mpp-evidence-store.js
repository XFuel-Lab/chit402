/**
 * Append-only MPP evidence side store.
 *
 * One JSONL file per agent: `mpp-evidence/<agent_id>.jsonl` beside the book
 * ledger. Never writes `usage-settled.jsonl` and never writes a receipt.
 * Each line is a whole row; a later line with the same `row_id` replaces it,
 * so an upgrade is one append and the history stays on disk. Reads never
 * create files. Flag OFF never opens a sidecar file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkMppSubmission,
  foldMppRecords,
  mppAdapterEnabled,
  parseMppSubmission,
  resolveMppSubmission,
} from './mpp-evidence.js';

const AGENT_ID = /^[1-9][0-9]*$/;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const APPEND_FLAGS = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT
  | (fs.constants.O_NOFOLLOW ?? 0);

let openCount = 0;

export function mppStoreOpenCount() {
  return openCount;
}

export function resetMppStoreOpenCount() {
  openCount = 0;
}

function resolveDir(opts) {
  if (opts.ledgerDir) return path.join(String(opts.ledgerDir), 'mpp-evidence');
  const agents = process.env.AGENTS_DIR;
  if (typeof agents === 'string' && agents.trim() !== '') {
    return path.join(path.resolve(agents.trim()), 'mpp-evidence');
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/agents/mpp-evidence');
}

export function mppEvidenceFile(agentId, opts = {}) {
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

/** Current rows for one agent. Missing file → []. Flag OFF never opens the sidecar. */
export function readMppEvidenceRows(agentId, opts = {}) {
  if (!mppAdapterEnabled(opts.env || process.env)) return [];
  const file = mppEvidenceFile(agentId, opts);
  if (!file) return [];
  const records = [];
  for (const line of readJournal(file).split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A torn or corrupt line is skipped; the rest of the journal stays readable.
    }
  }
  return foldMppRecords(records);
}

/** Append one record. A symlink in place of the journal is an error, never a write to its target. */
function appendRecord(agentId, record, opts) {
  const file = mppEvidenceFile(agentId, opts);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const fd = fs.openSync(file, APPEND_FLAGS, FILE_MODE);
  try {
    const text = readJournal(file);
    // A torn last line has no newline. Without one here, this record would join it and be lost.
    const lead = text && !text.endsWith('\n') ? '\n' : '';
    fs.appendFileSync(fd, `${lead}${JSON.stringify(record)}\n`, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Accept one submission. The chain check is awaited first; the decision then
 * runs on fresh rows and appends without yielding, so two concurrent
 * submissions of one payment still produce one row.
 */
export async function submitMppEvidence(agentId, body, opts = {}, rpc = {}) {
  if (!mppAdapterEnabled(opts.env || process.env) || !mppEvidenceFile(agentId, opts)) {
    return { ok: false, status: 404, body: { error: 'not_found' } };
  }
  const parsed = parseMppSubmission(body);
  if (!parsed.ok) return parsed;
  const { submission } = parsed;
  let decision = resolveMppSubmission(readMppEvidenceRows(agentId, opts), submission);
  if (decision.needs_check) {
    const outcome = await checkMppSubmission(submission, rpc);
    decision = resolveMppSubmission(readMppEvidenceRows(agentId, opts), submission, outcome);
  }
  if (!decision.ok) return decision;
  if (decision.record) appendRecord(agentId, decision.record, opts);
  return { ok: true, status: 200, body: { ok: true, idempotent: decision.idempotent, row: decision.row } };
}
