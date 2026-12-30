import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile, ensureDir, assertNotSymlink } from './config.js';

const QUEUE_FILE = 'queue.jsonl';
const ARCHIVE_FILE = 'archive.jsonl';
const COUNTERS_FILE = 'counters.json';
const LOCK_FILE = 'proxy.lock';
const ARCHIVE_MAX_DEFAULT = 50 * 1024 * 1024;

function noFollow() {
  return fs.constants.O_NOFOLLOW ?? 0;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function openStore({ dataDir, queueMaxBytes, archiveMaxBytes = ARCHIVE_MAX_DEFAULT, log }) {
  ensureDir(dataDir);
  const state = {
    dataDir,
    queueMaxBytes,
    archiveMaxBytes,
    log,
    locked: false,
    recording: true,
    records: [],
    archive: [],
    counters: {
      dropped: 0,
      dropped_since_sync: 0,
      unrecorded: 0,
      unreadable: 0,
      rejected: 0,
    },
    lockFd: null,
    queuedBytes: 0,
  };

  function file(name) {
    return path.join(dataDir, name);
  }

  function acquireLock() {
    const lockPath = file(LOCK_FILE);
    try {
      assertNotSymlink(lockPath);
      if (fs.existsSync(lockPath)) {
        let pid = 0;
        try {
          const raw = fs.readFileSync(lockPath, 'utf8').trim();
          pid = Number(raw);
        } catch {
          pid = 0;
        }
        if (pidAlive(pid)) {
          state.recording = false;
          log.error('data_dir_locked');
          return false;
        }
        try { fs.unlinkSync(lockPath); } catch { /* stale */ }
      }
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow();
      state.lockFd = fs.openSync(lockPath, flags, 0o600);
      fs.writeSync(state.lockFd, `${process.pid}\n`);
      fs.fsyncSync(state.lockFd);
      state.locked = true;
      return true;
    } catch (err) {
      state.recording = false;
      log.error('data_dir_unopened', { code: err && err.code ? err.code : 'lock_failed' });
      return false;
    }
  }

  function readJsonl(name) {
    const target = file(name);
    const rows = [];
    let text = '';
    try {
      assertNotSymlink(target);
      text = fs.readFileSync(target, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return rows;
      throw err;
    }
    if (!text) return rows;
    const endsWithNl = text.endsWith('\n');
    const lines = text.split('\n');
    if (!endsWithNl) {
      const torn = lines.pop();
      if (torn) {
        try {
          JSON.parse(torn);
          lines.push(torn);
        } catch {
          /* torn final line discarded */
        }
      }
    } else if (lines.length && lines[lines.length - 1] === '') {
      lines.pop();
    }
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line) continue;
      try {
        rows.push(JSON.parse(line));
      } catch {
        state.counters.unreadable += 1;
        log.error('queue_unreadable');
      }
    }
    return rows;
  }

  function writeJsonl(name, rows) {
    const body = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
    atomicWriteFile(file(name), body, 0o600);
  }

  function persistCounters() {
    atomicWriteFile(file(COUNTERS_FILE), `${JSON.stringify(state.counters)}\n`, 0o600);
  }

  function loadCounters() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file(COUNTERS_FILE), 'utf8'));
      if (parsed && typeof parsed === 'object') {
        for (const key of Object.keys(state.counters)) {
          if (Number.isInteger(parsed[key]) && parsed[key] >= 0) state.counters[key] = parsed[key];
        }
      }
    } catch {
      /* missing is fine */
    }
  }

  function recordBytes(record) {
    return Buffer.byteLength(`${JSON.stringify(record)}\n`);
  }

  function queueBytes() {
    return state.queuedBytes;
  }

  function recomputeQueuedBytes() {
    state.queuedBytes = state.records.reduce((sum, record) => sum + recordBytes(record), 0);
  }

  function archiveBytes() {
    return state.archive.reduce((sum, record) => sum + recordBytes(record), 0);
  }

  function dropOldestUntilFits(extra) {
    let droppedNow = 0;
    while (state.records.length && queueBytes() + extra > state.queueMaxBytes) {
      const gone = state.records.shift();
      state.queuedBytes = Math.max(0, state.queuedBytes - recordBytes(gone));
      droppedNow += 1;
    }
    if (droppedNow) {
      state.counters.dropped += droppedNow;
      state.counters.dropped_since_sync += droppedNow;
      persistCounters();
      writeJsonl(QUEUE_FILE, state.records);
      log.info('queue_dropped', { dropped: state.counters.dropped });
    }
  }

  function trimArchive() {
    let changed = false;
    while (state.archive.length && archiveBytes() > state.archiveMaxBytes) {
      state.archive.shift();
      changed = true;
    }
    if (changed) writeJsonl(ARCHIVE_FILE, state.archive);
  }

  acquireLock();
  if (state.recording) {
    loadCounters();
    state.records = readJsonl(QUEUE_FILE);
    state.archive = readJsonl(ARCHIVE_FILE);
    recomputeQueuedBytes();
    writeJsonl(QUEUE_FILE, state.records);
    persistCounters();
  }

  return {
    get recording() { return state.recording; },
    get counters() { return { ...state.counters }; },
    pending() { return state.records.slice(); },
    archived() { return state.archive.slice(); },
    incrementUnrecorded() {
      if (!state.recording) return;
      state.counters.unrecorded += 1;
      persistCounters();
    },
    saveRow(record) {
      if (!state.recording) return false;
      const extra = recordBytes(record);
      dropOldestUntilFits(extra);
      if (extra > state.queueMaxBytes) {
        state.counters.dropped += 1;
        state.counters.dropped_since_sync += 1;
        persistCounters();
        log.info('queue_dropped', { dropped: state.counters.dropped });
        return false;
      }
      state.records.push(record);
      state.queuedBytes += extra;
      const line = `${JSON.stringify(record)}\n`;
      const target = file(QUEUE_FILE);
      assertNotSymlink(target);
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollow();
      const fd = fs.openSync(target, flags, 0o600);
      try {
        fs.writeSync(fd, line);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try { fs.chmodSync(target, 0o600); } catch { /* ignore */ }
      return true;
    },
    matching(gateway, agentId) {
      return state.records.filter((record) => record.gateway === gateway && record.agent_id === agentId);
    },
    otherDestinationCount(gateway, agentId) {
      return state.records.filter((record) => record.gateway !== gateway || record.agent_id !== agentId).length;
    },
    markSynced(tuples, receipts) {
      if (!state.recording) return;
      const want = new Map();
      for (let i = 0; i < tuples.length; i += 1) {
        want.set(tuples[i], receipts[i]);
      }
      const remain = [];
      for (const record of state.records) {
        const key = `${record.row.sidecar_id}\0${record.row.call_id}\0${record.row.attempt_index}`;
        if (want.has(key)) {
          state.archive.push({
            ...record,
            receipt_id: want.get(key),
            status: 'synced',
          });
        } else {
          remain.push(record);
        }
      }
      state.records = remain;
      recomputeQueuedBytes();
      writeJsonl(ARCHIVE_FILE, state.archive);
      writeJsonl(QUEUE_FILE, state.records);
      trimArchive();
    },
    markRejected(tuples) {
      if (!state.recording) return;
      const want = new Set(tuples);
      const remain = [];
      for (const record of state.records) {
        const key = `${record.row.sidecar_id}\0${record.row.call_id}\0${record.row.attempt_index}`;
        if (want.has(key)) {
          state.archive.push({ ...record, status: 'rejected' });
          state.counters.rejected += 1;
        } else {
          remain.push(record);
        }
      }
      state.records = remain;
      recomputeQueuedBytes();
      persistCounters();
      writeJsonl(ARCHIVE_FILE, state.archive);
      writeJsonl(QUEUE_FILE, state.records);
      trimArchive();
    },
    noteSyncSuccess() {
      const dropped = state.counters.dropped_since_sync;
      state.counters.dropped_since_sync = 0;
      persistCounters();
      return dropped;
    },
    close() {
      state.recording = false;
      if (state.lockFd != null) {
        try { fs.closeSync(state.lockFd); } catch { /* ignore */ }
        state.lockFd = null;
      }
      if (state.locked) {
        try { fs.unlinkSync(file(LOCK_FILE)); } catch { /* ignore */ }
        state.locked = false;
      }
    },
  };
}

export function tupleKey(row) {
  return `${row.sidecar_id}\0${row.call_id}\0${row.attempt_index}`;
}

export function encodeSalt(salt) {
  return Buffer.from(salt).toString('hex');
}

export function decodeSalt(hex) {
  return Buffer.from(String(hex), 'hex');
}

export function randomId(prefix, randomBytes = crypto.randomBytes) {
  return `${prefix}${randomBytes(16).toString('hex')}`;
}
