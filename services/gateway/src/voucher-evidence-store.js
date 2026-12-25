/**
 * Append-only voucher-channel evidence side store.
 *
 * One JSONL file per agent: `voucher-evidence/<agent_id>.jsonl` beside the
 * book ledger. Never writes `usage-settled.jsonl`. Reads never create files.
 * Flag OFF never opens a sidecar file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { voucherChannelEvidenceEnabled } from './voucher-evidence.js';

const AGENT_ID = /^[1-9][0-9]*$/;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

let openCount = 0;

export function voucherStoreOpenCount() {
  return openCount;
}

export function resetVoucherStoreOpenCount() {
  openCount = 0;
}

function envOf(opts) {
  return opts?.env || process.env;
}

export function defaultVoucherEvidenceDir(ledgerDir = null) {
  if (ledgerDir) return path.join(String(ledgerDir), 'voucher-evidence');
  const fromEnv = process.env.CHIT_VOUCHER_EVIDENCE_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  const agents = process.env.AGENTS_DIR;
  if (typeof agents === 'string' && agents.trim() !== '') {
    return path.join(path.resolve(agents.trim()), 'voucher-evidence');
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/agents/voucher-evidence');
}

export function resolveVoucherEvidenceDir(opts = {}) {
  if (opts.dir != null && String(opts.dir).trim() !== '') return path.resolve(String(opts.dir));
  return defaultVoucherEvidenceDir(opts.ledgerDir || null);
}

export function canonicalVoucherAgentId(id) {
  if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 1) return String(id);
  if (typeof id !== 'string' || !AGENT_ID.test(id)) return null;
  return id;
}

function fileFor(agentId, opts) {
  const id = canonicalVoucherAgentId(agentId);
  if (!id) return null;
  return path.join(resolveVoucherEvidenceDir(opts), `${id}.jsonl`);
}

function noteOpen() {
  openCount += 1;
}

/**
 * Read voucher rows for one agent. Missing file → []. Never creates a file.
 * Flag OFF never opens the sidecar.
 */
export function readVoucherEvidenceRows(agentId, opts = {}) {
  if (!voucherChannelEvidenceEnabled(envOf(opts))) return [];
  const file = fileFor(agentId, opts);
  if (!file) return [];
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
      // A torn or corrupt line is skipped; the rest of the journal stays readable.
    }
  }
  return rows;
}

/**
 * Append one voucher evidence row. Creates the directory only on write.
 * Flag OFF refuses without opening a file.
 */
export function appendVoucherEvidenceRow(agentId, row, opts = {}) {
  if (!voucherChannelEvidenceEnabled(envOf(opts))) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const file = fileFor(agentId, opts);
  if (!file) return { ok: false, status: 400, error: 'invalid_agent_id' };
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  noteOpen();
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: FILE_MODE });
  return { ok: true };
}

/**
 * Append several voucher rows in one write. Callers preflight every row
 * before this, so a rejected multi-channel sweep writes nothing.
 */
export function appendVoucherEvidenceRows(agentId, rows, opts = {}) {
  if (!voucherChannelEvidenceEnabled(envOf(opts))) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) return { ok: true };
  const file = fileFor(agentId, opts);
  if (!file) return { ok: false, status: 400, error: 'invalid_agent_id' };
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  noteOpen();
  const body = list.map((row) => `${JSON.stringify(row)}\n`).join('');
  fs.appendFileSync(file, body, { encoding: 'utf8', mode: FILE_MODE });
  return { ok: true };
}

export function voucherEvidenceFileExists(agentId, opts = {}) {
  const file = fileFor(agentId, opts);
  if (!file) return false;
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}
