/**
 * Append-only buyer-acceptance side journal.
 *
 * One JSONL file per agent: `buyer-acceptance/<agent_id>.jsonl` beside the
 * book ledger. Never writes `usage-settled.jsonl` and never writes a receipt
 * slot. Reads never create files. Acceptance-flag OFF never opens a sidecar
 * file. The packet journal reader is only used after the packet flag is on.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buyerAcceptanceEnabled, canonicalAgentId } from './buyer-acceptance.js';

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

let openCount = 0;

export function buyerAcceptanceStoreOpenCount() {
  return openCount;
}

export function resetBuyerAcceptanceStoreOpenCount() {
  openCount = 0;
}

function envOf(opts) {
  return opts?.env || process.env;
}

export function defaultBuyerAcceptanceDir(ledgerDir = null) {
  if (ledgerDir) return path.join(String(ledgerDir), 'buyer-acceptance');
  const fromEnv = process.env.CHIT_BUYER_ACCEPTANCE_DIR;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return path.resolve(fromEnv.trim());
  const agents = process.env.AGENTS_DIR;
  if (typeof agents === 'string' && agents.trim() !== '') {
    return path.join(path.resolve(agents.trim()), 'buyer-acceptance');
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data/agents/buyer-acceptance');
}

export function resolveBuyerAcceptanceDir(opts = {}) {
  if (opts.dir != null && String(opts.dir).trim() !== '') return path.resolve(String(opts.dir));
  return defaultBuyerAcceptanceDir(opts.ledgerDir || null);
}

function fileFor(agentId, opts) {
  const id = canonicalAgentId(agentId);
  if (!id) return null;
  return path.join(resolveBuyerAcceptanceDir(opts), `${id}.jsonl`);
}

function noteOpen() {
  openCount += 1;
}

function readJournalFile(agentId, opts) {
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
 * Read acceptance rows for one agent. Missing file yields []. Never creates a file.
 * Flag OFF never opens the sidecar.
 */
export function readBuyerAcceptanceRows(agentId, opts = {}) {
  if (!buyerAcceptanceEnabled(envOf(opts))) return [];
  return readJournalFile(agentId, opts);
}

/**
 * Read the journal for a packet even when the acceptance write flag is off.
 * Missing file yields []. Never creates a file. Callers must already have
 * passed the packet flag gate.
 */
export function readBuyerAcceptanceJournal(agentId, opts = {}) {
  return readJournalFile(agentId, opts);
}

/**
 * Read every agent journal. Used to reject cross-agent points_to.
 * Flag OFF never opens a sidecar file.
 */
export function readAllBuyerAcceptanceRows(opts = {}) {
  if (!buyerAcceptanceEnabled(envOf(opts))) return [];
  const dir = resolveBuyerAcceptanceDir(opts);
  let names;
  try {
    noteOpen();
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const rows = [];
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue;
    const agentId = name.slice(0, -'.jsonl'.length);
    rows.push(...readBuyerAcceptanceRows(agentId, opts));
  }
  return rows;
}

/**
 * Append one row. Creates the directory only on write.
 * Flag OFF refuses without opening a file.
 */
export function appendBuyerAcceptanceRow(agentId, row, opts = {}) {
  if (!buyerAcceptanceEnabled(envOf(opts))) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const file = fileFor(agentId, opts);
  if (!file) return { ok: false, status: 400, error: 'invalid_agent_id' };
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  noteOpen();
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: FILE_MODE });
  return { ok: true, row };
}

export function buyerAcceptanceFileExists(agentId, opts = {}) {
  const file = fileFor(agentId, opts);
  if (!file) return false;
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function buyerAcceptanceDirExists(opts = {}) {
  const dir = resolveBuyerAcceptanceDir(opts);
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
